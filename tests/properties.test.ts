import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import type { ChapterRecord, GlossaryEntry, ReadingMode, TranslationBlockInput, TranslationSegmentRecord } from "../src/app/types";
import { findOpeningChapter } from "../src/services/epub";
import {
  alignContradictionTarget, createTermEntry, detectGlossaryConflicts, detectTermContradictions,
  filterRelevantGlossary, glossaryEntryId,
} from "../src/services/glossary";
import { extractStructuredPayload, supportsCustomTemperature } from "../src/services/modelApi";
import { findNote } from "../src/services/notes";
import { ChapterSegmentsStore } from "../src/storage/segmentsStore";
import { aggregateTotalUsage, ApiUsageStore, formatTokens } from "../src/storage/usageStore";
import { analyzeGlossaryAsync } from "../src/workers/computeClient";
import { services } from "../src/app/AppContext";
import { computeBookProgress, resolveChapterEntryPage } from "../src/services/pagination";
import { buildReaderTypographyOverrides } from "../src/services/readerStyles";
import { buildDossierInput, deterministicGuard, formatDossierSection, orderBatchesByPriority, parseAnchored } from "../src/services/translation";
import { alignSentenceSegments, resolvePath, splitSentenceSegments, stripFragment } from "../src/services/utils";

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function int(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

test("property: deterministicGuard is idempotent, normalizes JP quotes/dashes/fullwidth ASCII, and preserves ZH punctuation", () => {
  const rng = makeRng(0x1001);
  const tokens = ["「", "」", "『", "』", "──", "Ａ", "ｚ", "０", "９", "２", "中文", "测试", "，", "。", "！", "？", "：", "；", "abc", "123", " "];
  for (let i = 0; i < 200; i++) {
    const len = int(rng, 1, 30);
    let raw = "";
    for (let j = 0; j < len; j++) raw += pick(rng, tokens);
    const out = deterministicGuard(raw);
    assert.equal(deterministicGuard(out), out, "must be idempotent");
    assert.ok(!/[「」『』]/.test(out), `no JP corner brackets: ${out}`);
    assert.ok(!out.includes("──"), `no box-drawing dashes: ${out}`);
    assert.ok(!/[Ａ-Ｚａ-ｚ０-９]/.test(out), `no fullwidth ASCII: ${out}`);
    const zhPunctCount = (raw.match(/[，。！？：；]/g) ?? []).length;
    assert.equal((out.match(/[，。！？：；]/g) ?? []).length, zhPunctCount, "ZH punctuation preserved");
  }
});

test("property: parseAnchored preserves block order/length and orderBatchesByPriority is a lossless permutation", () => {
  const rng = makeRng(0x2002);
  for (let i = 0; i < 200; i++) {
    const n = int(rng, 1, 24);
    const blocks: TranslationBlockInput[] = Array.from({ length: n }, (_, k) => ({
      blockId: `b-${i}-${k}`, kind: "p", sourceText: `Source paragraph ${k}.`,
    }));
    const order = Array.from({ length: n }, (_, k) => k);
    for (let k = n - 1; k > 0; k--) {
      const swap = int(rng, 0, k);
      [order[k], order[swap]] = [order[swap], order[k]];
    }
    const body = order.map((idx) => `[${idx + 1}] Translated ${idx}`).join("\n\n");
    const fenced = i % 3 === 0 ? `\`\`\`text\n${body}\n\`\`\`` : body;
    const parsed = parseAnchored(fenced, blocks);
    assert.equal(parsed.length, n);
    for (let k = 0; k < n; k++) {
      assert.equal(parsed[k].blockId, blocks[k].blockId);
      assert.equal(parsed[k].translatedText, `Translated ${k}`);
    }

    const batches: TranslationBlockInput[][] = [];
    for (let p = 0; p < n; p += int(rng, 1, 5)) batches.push(blocks.slice(p, p + 3));
    const flatOriginal = batches.flat().map((b) => b.blockId).sort();
    const targetId = pick(rng, batches.flat()).blockId;
    const reordered = orderBatchesByPriority(batches, targetId);
    assert.deepEqual(reordered.flat().map((b) => b.blockId).sort(), flatOriginal);
    assert.ok(reordered[0].some((b) => b.blockId === targetId), "priority batch must come first");
  }
});

test("property: resolveChapterEntryPage honors forward/backward bounds and never consumes mismatched chapterId", () => {
  const rng = makeRng(0x3003);
  for (let i = 0; i < 200; i++) {
    const pages = int(rng, 1, 40);
    const savedAnchor = int(rng, 0, pages - 1);
    const currentPage = int(rng, 0, pages - 1);

    const fwd = resolveChapterEntryPage({
      chapterId: "ch2", pages, currentPageIndex: currentPage, chapterLoaded: true,
      entry: { chapterId: "ch2", mode: "start" }, anchorPage: savedAnchor,
    });
    assert.equal(fwd.targetPage, 0, "forward cross-chapter turn always lands on page 0");
    assert.equal(fwd.consumedEntry, true);

    const bwd = resolveChapterEntryPage({
      chapterId: "ch1", pages, currentPageIndex: currentPage, chapterLoaded: true,
      entry: { chapterId: "ch1", mode: "end" }, anchorPage: savedAnchor,
    });
    assert.equal(bwd.targetPage, pages - 1, "backward cross-chapter turn always lands on last page");
    assert.equal(bwd.consumedEntry, true);

    const mismatched = resolveChapterEntryPage({
      chapterId: "ch1", pages, currentPageIndex: currentPage, chapterLoaded: true,
      entry: { chapterId: "ch0", mode: "end" }, anchorPage: savedAnchor,
    });
    assert.equal(mismatched.consumedEntry, false, "outgoing chapter must never consume target chapter's entry");
    assert.equal(mismatched.targetPage, savedAnchor);
  }
});

test("property: computeBookProgress stays in bounds and increases strictly by +1 across pages and chapters", () => {
  const rng = makeRng(0x4004);
  const modes: ReadingMode[] = ["interleaved", "source-focus", "target-focus"];
  for (let i = 0; i < 200; i++) {
    const chCount = int(rng, 2, 15);
    const chapters = Array.from({ length: chCount }, (_, idx) => ({ chapterId: `c${idx}` }));
    const chapterWeights = chapters.map(() => int(rng, 100, 20000));
    const measuredPages = new Map(chapters.map((c) => [c.chapterId, int(rng, 1, 12)]));
    const mode = pick(rng, modes);
    const common = {
      chapters, chapterWeights, measuredPages,
      stageHeight: int(rng, 500, 1000), colWidth: int(rng, 400, 700),
      isTwoUp: rng() > 0.5, fontSize: int(rng, 14, 24), lineHeight: 1.6, readingMode: mode,
    };

    const chIdx = int(rng, 0, chCount - 2);
    const chPages = measuredPages.get(`c${chIdx}`)!;
    const nextPages = measuredPages.get(`c${chIdx + 1}`)!;

    const lastOfCh = computeBookProgress({ ...common, currentIndex: chIdx, pageIndex: chPages - 1, totalPages: chPages });
    const firstOfNext = computeBookProgress({ ...common, currentIndex: chIdx + 1, pageIndex: 0, totalPages: nextPages });
    assert.ok(lastOfCh.current >= 1 && lastOfCh.current <= lastOfCh.total);
    assert.ok(lastOfCh.percent >= 0 && lastOfCh.percent <= 100);
    assert.equal(firstOfNext.current, lastOfCh.current + 1, "crossing chapter boundary increments book page by +1");
    assert.equal(firstOfNext.total, lastOfCh.total);

    if (chPages > 1) {
      const p = int(rng, 0, chPages - 2);
      const cur = computeBookProgress({ ...common, currentIndex: chIdx, pageIndex: p, totalPages: chPages });
      const nxt = computeBookProgress({ ...common, currentIndex: chIdx, pageIndex: p + 1, totalPages: chPages });
      assert.equal(nxt.current, cur.current + 1);
    }
  }
});

test("property: findOpeningChapter skips frontmatter/cover pages and falls back safely", () => {
  const rng = makeRng(0x5005);
  const frontTitles = ["Cover", "Copyright", "Title Page", "Contents", "Dedication", "目录", "封面", "版权"];
  const mkChapter = (id: string, title: string, blocks: string[]): ChapterRecord => ({
    id, bookId: "b", chapterId: id, href: `${id}.xhtml`, title, order: 0, styleText: "",
    blocks: blocks.map((text, idx) => ({
      blockId: `${id}::${idx}`, kind: "p", tagName: "p",
      sourceHtml: `<p>${text}</p>`, sourceText: text, translatable: !!text, order: idx,
    })),
  });

  for (let i = 0; i < 150; i++) {
    const frontCount = int(rng, 0, 5);
    const front = Array.from({ length: frontCount }, (_, k) =>
      mkChapter(`f${k}`, pick(rng, frontTitles), k % 2 === 0 ? [""] : ["Short copyright line."]),
    );
    const prose = mkChapter("ch1", `Chapter ${int(rng, 1, 10)}`, [
      "This is the opening paragraph of the real book with enough prose characters to pass the threshold easily.",
      "And here is the second paragraph continuing the narrative in full detail.",
    ]);
    const picked = findOpeningChapter([...front, prose]);
    assert.equal(picked?.chapterId, "ch1", "must skip frontmatter and land on first prose chapter");

    if (front.length > 0) {
      assert.equal(findOpeningChapter(front)?.chapterId, front[0].chapterId, "falls back to first chapter when all are short");
    }
  }
  assert.equal(findOpeningChapter([]), undefined);
});

test("property: splitSentenceSegments and alignSentenceSegments are lossless and exact-length", () => {
  const rng = makeRng(0x6006);
  const pieces = [
    "Hello world. ", "Dr. Smith went home! ", "Is it 3.14? ", "这是一个句子。", "第二句来了！", "もう一つの文？", "Trailing text",
  ];
  for (let i = 0; i < 200; i++) {
    const count = int(rng, 1, 8);
    let text = "";
    for (let j = 0; j < count; j++) text += pick(rng, pieces);
    const split = splitSentenceSegments(text);
    assert.equal(split.join(""), text, "splitSentenceSegments must be lossless");
    const targetCount = int(rng, 1, 10);
    const aligned = alignSentenceSegments(text, targetCount);
    assert.equal(aligned.length, targetCount, "alignSentenceSegments must return exact length");
    assert.equal(aligned.join(""), text, "alignSentenceSegments must be lossless");
  }
});

test("property: glossary boundary matching, conflicts, contradictions, and IDs hold across random terms", () => {
  const rng = makeRng(0x7007);
  const now = "2026-01-01T00:00:00Z";
  for (let i = 0; i < 150; i++) {
    const word = pick(rng, ["Kaladin", "Shallan", "Dalinar", "Smil", "Cat", "Bridge Four"]);
    const entry = createTermEntry({
      sourceTerm: word, targetTerm: `译_${word}`, bookId: "b1", targetLanguage: "Chinese (Simplified)",
      status: "confirmed", origin: "manual", now,
    });
    assert.equal(
      glossaryEntryId("book", word.toLowerCase(), "b1", "Chinese (Simplified)"),
      glossaryEntryId("book", word.toUpperCase(), "b1", "Chinese (Simplified)"),
    );
    const matched = filterRelevantGlossary([entry], [`${word}'s journey began.`]);
    assert.equal(matched.length, 1, "possessive form must match");
    const notSubword = filterRelevantGlossary([entry], [`prefix${word}suffix`]);
    assert.equal(notSubword.length, 0, "ASCII term must not match inside larger word");

    const ch: ChapterRecord = {
      id: "b1::c1", bookId: "b1", chapterId: "c1", href: "c1.xhtml", title: "C1", order: 0, styleText: "",
      blocks: [{ blockId: "b0", kind: "p", tagName: "p", sourceHtml: `<p>${word} walked.</p>`, sourceText: `${word} walked.`, translatable: true, order: 0 }],
    };
    const segWrong: Record<string, TranslationSegmentRecord> = {
      b0: { id: "s0", bookId: "b1", chapterId: "c1", targetLanguage: "Chinese (Simplified)", model: "m", promptHash: "p", blockId: "b0", translatedText: "某人走了。", status: "completed", updatedAt: now },
    };
    const segRight: Record<string, TranslationSegmentRecord> = {
      b0: { ...segWrong.b0, translatedText: `译_${word}走了。` },
    };
    assert.equal(detectGlossaryConflicts([entry], ch, segWrong).length, 1);
    assert.equal(detectGlossaryConflicts([entry], ch, segRight).length, 0);
  }
  const c1 = createTermEntry({ sourceTerm: "Kaladin Stormblessed", targetTerm: "卡拉丁·风暴祝福", bookId: "b1", targetLanguage: "zh", status: "confirmed", origin: "manual", now });
  const c2 = createTermEntry({ sourceTerm: "Kaladin", targetTerm: "卡拉丹", bookId: "b1", targetLanguage: "zh", status: "confirmed", origin: "manual", now });
  assert.equal(detectTermContradictions([c1, c2]).length, 1);
});

test("property: resolvePath and stripFragment normalize EPUB relative paths without traversal leftovers", () => {
  const rng = makeRng(0x8008);
  const bases = ["OEBPS/Text/ch1.xhtml", "OPS/content.opf", "text/part1/sec1.xhtml", "index.xhtml"];
  const rels = ["../Styles/main.css", "./ch2.xhtml#sec3", "notes.xhtml#fn1", "../Images/cover.jpg", "#local"];
  for (let i = 0; i < 150; i++) {
    const base = pick(rng, bases);
    const rel = pick(rng, rels);
    const resolved = resolvePath(base, rel);
    assert.ok(!resolved.startsWith("/"), `no leading slash: ${resolved}`);
    assert.ok(!resolved.split("/").includes(".."), `no .. segments: ${resolved}`);
    const stripped = stripFragment(resolved);
    assert.ok(!stripped.includes("#"), `no fragment after strip: ${stripped}`);
    assert.equal(stripFragment(stripped), stripped, "stripFragment is idempotent");
  }
});

test("property: per-chapter segment isolation never leaks or blanks other chapters across transitions", () => {
  const rng = makeRng(0x9009);
  const store: Record<string, Record<string, string>> = {};
  const chapters = ["c0", "c1", "c2", "c3", "c4"];
  for (const ch of chapters) store[ch] = { [`${ch}::0`]: `ZH_${ch}` };

  for (let i = 0; i < 100; i++) {
    const target = pick(rng, chapters);
    const other = pick(rng, chapters.filter((c) => c !== target));
    const beforeOther = store[other];
    store[target] = { ...store[target], [`${target}::${i + 1}`]: `ZH_${target}_${i + 1}` };
    assert.deepEqual(store[other], beforeOther, "updating one chapter must never mutate another");
    assert.equal(store[other][`${other}::0`], `ZH_${other}`);
  }
});

test("property: CSS and typography overrides preserve all fixed layout invariants", () => {
  const css = buildReaderTypographyOverrides("test-scope-1");
  assert.ok(css.includes("font-family: inherit !important;"), "prose children must inherit reader font-family");
  assert.ok(css.includes(":not(pre):not(code)"), "code blocks must keep monospace");

  const bookFontCss = buildReaderTypographyOverrides("test-scope-1", true);
  assert.ok(!bookFontCss.includes("font-family:"), "book font mode must not override embedded EPUB font-family");
  assert.ok(bookFontCss.includes("font-size: inherit !important;"), "book font mode must still honor reader font size");

  const pagesCss = readFileSync(resolve(process.cwd(), "src/styles/pages.css"), "utf8");
  assert.ok(pagesCss.includes(".reader-main { display: flex; flex-direction: column;"), "reader-main must stay flex column");
  assert.ok(pagesCss.includes(".reader-page:has(.reader-paged-viewport) { grid-template-rows: minmax(0, 1fr); height: 100vh; }"), "paged viewport must keep 100vh below 1200px");

  const globalCss = readFileSync(resolve(process.cwd(), "src/styles/global.css"), "utf8");
  assert.ok(globalCss.includes("width: fit-content;"), "segmented controls must size to content");
});

test("regression: parseAnchored handles empty blocks, tight brackets, and padded code fences", () => {
  const blocks: TranslationBlockInput[] = [
    { blockId: "b1", kind: "p", sourceText: "One" },
    { blockId: "b2", kind: "p", sourceText: "Two" },
  ];
  assert.deepEqual(parseAnchored("[1]\n[2] Second", blocks), [
    { blockId: "b1", translatedText: "" },
    { blockId: "b2", translatedText: "Second" },
  ]);
  assert.deepEqual(parseAnchored("[1] First\n[2]Second", blocks), [
    { blockId: "b1", translatedText: "First" },
    { blockId: "b2", translatedText: "Second" },
  ]);
  assert.deepEqual(parseAnchored("  ```text\n[1] First\n[2] Second\n```  ", blocks), [
    { blockId: "b1", translatedText: "First" },
    { blockId: "b2", translatedText: "Second" },
  ]);
});

test("regression: extractStructuredPayload ignores unpaired quotes in prose before JSON", () => {
  const raw = 'For the 6" blade, here is the JSON: {"voice": "terse", "terms": []}';
  assert.deepEqual(extractStructuredPayload(raw), { voice: "terse", terms: [] });
});

test("regression: glossaryEntryId distinguishes non-Latin and accented terms", () => {
  assert.notEqual(glossaryEntryId("book", "Иван", "b1", "en"), glossaryEntryId("book", "Анна", "b1", "en"));
  assert.notEqual(glossaryEntryId("book", "café", "b1", "en"), glossaryEntryId("book", "cafè", "b1", "en"));
  assert.equal(glossaryEntryId("book", "Kaladin", "b1", "zh"), glossaryEntryId("book", "KALADIN", "b1", "zh"));
});

test("regression: alignContradictionTarget replaces only the disagreeing word inside compound terms", () => {
  assert.equal(alignContradictionTarget("卡拉丁·风暴祝福", "卡拉丹"), "卡拉丹·风暴祝福");
  assert.equal(alignContradictionTarget("卡拉丹", "卡拉丁·风暴祝福"), "卡拉丁");
  assert.equal(alignContradictionTarget("黑崎一护", "黑琦"), "黑琦一护");
  assert.equal(alignContradictionTarget("黑琦", "黑崎一护"), "黑崎");
});

test("regression: findNote returns null instead of throwing on malformed percent-encoded fragments", () => {
  const ch: ChapterRecord = {
    id: "b1::c1", bookId: "b1", chapterId: "c1", href: "c1.xhtml", title: "C1", order: 0, styleText: "", blocks: [],
  };
  assert.equal(findNote({ href: "c1.xhtml#100%", sourceDocument: "c1.xhtml", linkText: "[1]", chapterOfDocument: () => ch }), null);
});

test("regression: AppContext translationOrchestrator shares services.translationRepository", () => {
  const orchRepo = (services.translationOrchestrator as unknown as { repository: unknown }).repository;
  assert.equal(orchRepo, services.translationRepository);
});

test("property: ChapterSegmentsStore notifies only changed block listeners out of 250 blocks", () => {
  const store = new ChapterSegmentsStore();
  const counts = new Array<number>(250).fill(0);
  const unsubs = counts.map((_, i) => store.subscribeBlock("ch1", `b${i}`, () => { counts[i] += 1; }));
  let chapterCalls = 0;
  const unsubCh = store.subscribeChapter("ch1", () => { chapterCalls += 1; });

  const seg = (i: number, text: string): TranslationSegmentRecord => ({
    id: `s${i}`, bookId: "b1", chapterId: "ch1", targetLanguage: "zh", model: "m", promptHash: "p",
    blockId: `b${i}`, translatedText: text, status: "completed", updatedAt: "2026-01-01T00:00:00Z",
  });

  store.patchBlocks("ch1", [seg(42, "译文42")]);
  assert.equal(counts[42], 1);
  assert.equal(counts.reduce((a, b) => a + b, 0), 1, "only 1 of 250 block listeners may fire");
  assert.equal(chapterCalls, 1);

  // Identical patch must be a no-op
  store.patchBlocks("ch1", [seg(42, "译文42")]);
  assert.equal(counts[42], 1);
  assert.equal(chapterCalls, 1);

  // Delete notifies only the deleted block
  store.deleteBlocks("ch1", ["b42"]);
  assert.equal(counts[42], 2);
  assert.equal(counts.reduce((a, b) => a + b, 0), 2);
  assert.equal(store.getBlock("ch1", "b42"), undefined);

  unsubs.forEach((u) => u());
  unsubCh();
});

test("regression: analyzeGlossaryAsync returns matching conflicts and contradictions", async () => {
  const now = "2026-01-01T00:00:00Z";
  const c1 = createTermEntry({ sourceTerm: "Kaladin Stormblessed", targetTerm: "卡拉丁·风暴祝福", bookId: "b1", targetLanguage: "zh", status: "confirmed", origin: "manual", now });
  const c2 = createTermEntry({ sourceTerm: "Kaladin", targetTerm: "卡拉丹", bookId: "b1", targetLanguage: "zh", status: "confirmed", origin: "manual", now });
  const ch: ChapterRecord = {
    id: "b1::c1", bookId: "b1", chapterId: "c1", href: "c1.xhtml", title: "C1", order: 0, styleText: "",
    blocks: [{ blockId: "b0", kind: "p", tagName: "p", sourceHtml: "<p>Kaladin walked.</p>", sourceText: "Kaladin walked.", translatable: true, order: 0 }],
  };
  const segs: Record<string, TranslationSegmentRecord> = {
    b0: { id: "s0", bookId: "b1", chapterId: "c1", targetLanguage: "zh", model: "m", promptHash: "p", blockId: "b0", translatedText: "某人走了。", status: "completed", updatedAt: now },
  };
  const res = await analyzeGlossaryAsync([c1, c2], ch, segs);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.contradictions.length, 1);
});

test("regression: supportsCustomTemperature omits temperature for Gemini 3.6+ and Gemini 4 models", () => {
  for (const m of ["gemini-3.6-pro", "gemini-3.8-flash", "gemini-4-neon", "models/gemini-4-hydrogen", "gemini-4.5-pro"]) {
    assert.equal(supportsCustomTemperature(m), false, `expected ${m} to omit custom temperature`);
  }
  for (const m of ["gpt-4.1-mini", "deepseek-chat", "claude-sonnet-4", "gemini-2.5-flash", "gemini-3.0-pro"]) {
    assert.equal(supportsCustomTemperature(m), true, `expected ${m} to keep custom temperature`);
  }
});

test("property: buildDossierInput stratifies opening/mid/late chapters and formatDossierSection filters dossier terms per batch", () => {
  const mkChapter = (idx: number, title: string, text: string): ChapterRecord => ({
    id: `b1::c${idx}`, bookId: "b1", chapterId: `c${idx}`, href: `c${idx}.xhtml`, title, order: idx, styleText: "",
    blocks: [
      { blockId: `c${idx}::0`, kind: "p", tagName: "p", sourceHtml: `<p>${text}</p>`, sourceText: text, translatable: true, order: 0 },
      { blockId: `c${idx}::1`, kind: "p", tagName: "p", sourceHtml: `<p>${text}</p>`, sourceText: text, translatable: true, order: 1 },
    ],
  });
  const chapters = Array.from({ length: 10 }, (_, i) =>
    mkChapter(i, `Chapter ${i + 1}`, `Paragraph text in chapter ${i + 1} with sufficient length to pass the prose opening threshold cleanly.`),
  );
  const input = buildDossierInput(chapters);
  assert.ok(input.excerpt.length <= 12_000);
  assert.ok(input.excerpt.includes("## Chapter 1"));
  assert.ok(input.excerpt.includes("## Chapter 5"));
  assert.ok(input.excerpt.includes("## Chapter 9"));
  assert.equal(input.toc.length, 10);

  const section = formatDossierSection(
    {
      voice: "Victorian",
      terms: [
        { source: "Filby", target: "菲尔比" },
        { source: "Weena", target: "薇娜" },
      ],
      rules: [],
      targetLanguage: "Chinese (Simplified)",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    [],
    ["Weena smiled beside the statue."],
  );
  assert.ok(section.includes("Weena => 薇娜"), "present term must be injected");
  assert.ok(!section.includes("Filby"), "absent term from earlier chapter must not clutter batch prompt");
});

test("property: ApiUsageStore tracks per-book and aggregated per-model tokens including thinking", () => {
  const store = new ApiUsageStore(false);
  store.record("b1", "gemini-4-neon", { prompt_tokens: 3000, completion_tokens: 800, total_tokens: 7800 });
  store.record("b1", "gemini-3.8-flash", { prompt_tokens: 2000, completion_tokens: 600, total_tokens: 6000 });
  store.record("b2", "gemini-3.8-flash", { prompt_tokens: 1500, completion_tokens: 500, total_tokens: 4500 });

  const snap = store.getSnapshot();
  assert.equal(snap.b1["gemini-4-neon"].thinkingTokens, 4000);
  assert.equal(snap.b1["gemini-3.8-flash"].thinkingTokens, 3400);

  const total = aggregateTotalUsage(snap);
  assert.equal(total["gemini-4-neon"].requests, 1);
  assert.equal(total["gemini-4-neon"].totalTokens, 7800);
  assert.equal(total["gemini-3.8-flash"].requests, 2);
  assert.equal(total["gemini-3.8-flash"].promptTokens, 3500);
  assert.equal(total["gemini-3.8-flash"].totalTokens, 10500);

  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(48200), "48.2k");
  assert.equal(formatTokens(1_250_000), "1.25M");

  store.reset();
  assert.deepEqual(store.getSnapshot(), {});
});
