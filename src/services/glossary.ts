import type {
  ChapterRecord, GlossaryEntry, GlossaryScope, TermOrigin, TermStatus, TranslationSegmentRecord,
} from "../app/types";

interface ParsedGlossaryLine { sourceTerm: string; targetTerm: string; note?: string }
export interface GlossaryConflict {
  sourceTerm: string; expectedTargetTerm: string; matchedCount: number; mismatchedCount: number;
  observedTerms: string[]; blockIds: string[]; example: string;
}
export interface TermContradiction { word: string; entries: GlossaryEntry[] }

const UNSPACED_SCRIPTS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const UNSPACED_SCRIPT = new RegExp(`[${UNSPACED_SCRIPTS}]`, "u");
const ID_UNSAFE = /[^\p{L}\p{N}]+/gu;
const HAN_CHARACTER = /\p{Script=Han}/u;
const SENTENCE_BREAK = /[\s·・‧、。，；：！？…—“”‘’"'()（）\[\]【】]/u;
const MAX_SHARED_RUN = 4;
const MIN_SHARED_RENDERING = 2;

export const termStatus = (entry: GlossaryEntry): TermStatus => entry.status ?? "confirmed";

export function parseGlossaryText(input: string): ParsedGlossaryLine[] {
  const entries: ParsedGlossaryLine[] = [];
  for (const line of input.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const [pair, note] = line.split("|", 2);
    const [sourceTerm, targetTerm] = pair.split("=", 2).map((part) => part.trim());
    if (sourceTerm && targetTerm) entries.push({ sourceTerm, targetTerm, note: note?.trim() || undefined });
  }
  return entries;
}

export function serializeGlossaryText(entries: GlossaryEntry[]): string {
  return entries
    .sort((a, b) => a.sourceTerm.localeCompare(b.sourceTerm))
    .map((e) => (e.note ? `${e.sourceTerm} = ${e.targetTerm} | ${e.note}` : `${e.sourceTerm} = ${e.targetTerm}`))
    .join("\n");
}

function buildEntry(input: Omit<GlossaryEntry, "id" | "updatedAt" | "targetLanguage"> & { targetLanguage: string; now: string }): GlossaryEntry {
  const { now, ...rest } = input;
  return { id: glossaryEntryId(rest.scope, rest.sourceTerm, rest.bookId, rest.targetLanguage), ...rest, updatedAt: now };
}

export function createGlossaryEntries(input: {
  lines: ParsedGlossaryLine[]; scope: GlossaryScope; bookId?: string; targetLanguage: string; now: string;
}): GlossaryEntry[] {
  const deduped = new Map<string, ParsedGlossaryLine>();
  for (const line of input.lines) deduped.set(line.sourceTerm.toLowerCase(), line);
  return Array.from(deduped.values(), (line) => buildEntry({
    scope: input.scope, bookId: input.bookId, sourceTerm: line.sourceTerm, targetTerm: line.targetTerm,
    targetLanguage: input.targetLanguage, note: line.note, status: "confirmed", origin: "manual", now: input.now,
  }));
}

export function createTermEntry(input: {
  sourceTerm: string; targetTerm: string; bookId: string; targetLanguage: string; status: TermStatus; origin: TermOrigin;
  note?: string; aliases?: string[]; chapterId?: string; now: string;
}): GlossaryEntry {
  return buildEntry({ ...input, scope: "book", sourceTerm: input.sourceTerm.trim(), targetTerm: input.targetTerm.trim() });
}

export function glossaryEntryId(scope: GlossaryScope, sourceTerm: string, bookId: string | undefined, targetLanguage: string): string {
  const norm = (v: string) => v.trim().toLowerCase().replace(ID_UNSAFE, "-");
  return [scope, bookId ?? "shared", norm(targetLanguage) || "any", norm(sourceTerm)].join("::");
}

export function selectForLanguage(entries: GlossaryEntry[], targetLanguage: string): GlossaryEntry[] {
  const byTerm = new Map<string, GlossaryEntry>();
  for (const entry of entries) {
    if (entry.targetLanguage && entry.targetLanguage !== targetLanguage) continue;
    const key = entry.sourceTerm.toLowerCase();
    const existing = byTerm.get(key);
    if (!existing || (!existing.targetLanguage && entry.targetLanguage)) byTerm.set(key, entry);
  }
  return Array.from(byTerm.values());
}

export function selectForChapter(entries: GlossaryEntry[], chapterId: string | undefined): GlossaryEntry[] {
  return entries.filter((e) => termStatus(e) !== "proposed" || !e.chapterId || e.chapterId === chapterId);
}

const activeGlossaryEntries = (entries: GlossaryEntry[]) =>
  entries.filter((e) => termStatus(e) !== "dismissed" && e.targetTerm.trim());

function sharedUnits(value: string, prefixesOnly = false): string[] {
  const units: string[] = [];
  for (const word of value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    if (!UNSPACED_SCRIPT.test(word)) {
      if (word.length >= 2) units.push(word);
      continue;
    }
    for (let len = 2; len <= Math.min(MAX_SHARED_RUN, word.length); len += 1) {
      const starts = prefixesOnly ? 1 : word.length - len + 1;
      for (let i = 0; i < starts; i += 1) units.push(word.slice(i, i + len));
    }
  }
  return units;
}

const minRunLength = (run: string, spacedMin: number) => (UNSPACED_SCRIPT.test(run) ? 2 : spacedMin);
const scriptRuns = (value: string, minLen: number) => value.split(/[^\p{L}\p{N}]+/u).filter((r) => r.length >= minRunLength(r, minLen));

function usableAliases(entry: GlossaryEntry): string[] {
  const own = new Set(sharedUnits(entry.sourceTerm));
  return (entry.aliases ?? [])
    .map((a) => a.trim())
    .filter((a) => a && a.toLowerCase() !== entry.sourceTerm.toLowerCase() && sharedUnits(a).some((u) => own.has(u)));
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;
const WORD_TOKEN_RE = /[\p{L}\p{N}_]+/gu;

function termWordTokens(term: string): string[] | null {
  if (UNSPACED_SCRIPT.test(term)) return null;
  const tokens = term.toLowerCase().match(WORD_TOKEN_RE);
  return tokens?.length ? tokens : null;
}

function sourceTermMatcher(sourceTerm: string): (text: string, lower?: string) => boolean {
  if (UNSPACED_SCRIPT.test(sourceTerm)) return (text) => text.includes(sourceTerm);
  const term = sourceTerm.toLowerCase();
  return (text, lower) => {
    const hay = lower ?? text.toLowerCase();
    for (let i = hay.indexOf(term); i !== -1; i = hay.indexOf(term, i + 1)) {
      if ((i === 0 || !WORD_CHAR.test(hay[i - 1])) && (i + term.length === hay.length || !WORD_CHAR.test(hay[i + term.length]))) return true;
    }
    return false;
  };
}

function matchesWithWordSet(term: string, wordSet: Set<string>, haystack: string, lower: string): boolean {
  const tokens = termWordTokens(term);
  if (tokens) {
    for (const token of tokens) if (!wordSet.has(token)) return false;
    if (tokens.length === 1 && tokens[0].length === term.length) return true;
  }
  return sourceTermMatcher(term)(haystack, lower);
}

export function filterRelevantGlossary(entries: GlossaryEntry[], blockTexts: string[]): GlossaryEntry[] {
  const active = activeGlossaryEntries(entries);
  if (!active.length) return [];
  const haystack = blockTexts.join("\n");
  const lower = haystack.toLowerCase();
  const wordSet = new Set(lower.match(WORD_TOKEN_RE) ?? []);
  return active.filter((e) =>
    matchesWithWordSet(e.sourceTerm, wordSet, haystack, lower) ||
    usableAliases(e).some((a) => matchesWithWordSet(a, wordSet, haystack, lower)),
  );
}

export function buildGlossaryPrompt(entries: GlossaryEntry[]): string {
  if (!entries.length) return "";
  const lines = entries.map((e) => {
    const aliases = usableAliases(e);
    return `- ${e.sourceTerm} => ${e.targetTerm}${aliases.length ? ` [also appears as: ${aliases.join(", ")}]` : ""}`;
  });
  return [
    "Fixed glossary entries. You must use these translations exactly and consistently whenever the source term appears.",
    "Where an entry lists other forms it appears as, render those consistently with the entry — a surname on its own keeps the same characters it has inside the full name.",
    ...lines,
  ].join("\n");
}

export function detectGlossaryConflicts(
  entries: GlossaryEntry[],
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): GlossaryConflict[] {
  if (!chapter) return [];
  const translatedBlocks: { blockId: string; source: string; lower: string; translated: string }[] = [];
  const blocksByWord = new Map<string, number[]>();
  for (const b of chapter.blocks) {
    const translated = segmentsByBlockId[b.blockId]?.translatedText;
    if (!b.sourceText || !translated) continue;
    const idx = translatedBlocks.length;
    const lower = b.sourceText.toLowerCase();
    translatedBlocks.push({ blockId: b.blockId, source: b.sourceText, lower, translated });
    const seen = new Set<string>();
    for (const token of lower.match(WORD_TOKEN_RE) ?? []) {
      if (seen.has(token)) continue;
      seen.add(token);
      const list = blocksByWord.get(token);
      if (list) list.push(idx);
      else blocksByWord.set(token, [idx]);
    }
  }
  if (!translatedBlocks.length) return [];
  let chapterText: string | undefined;

  const findings: GlossaryConflict[] = [];
  for (const entry of entries) {
    if (termStatus(entry) !== "confirmed" || !entry.targetTerm.trim()) continue;
    const tokens = termWordTokens(entry.sourceTerm);
    let candidateIndices: number[] | undefined;
    let exactTokenMatch = false;
    if (tokens) {
      for (const token of tokens) {
        const list = blocksByWord.get(token);
        if (!list) { candidateIndices = []; break; }
        if (!candidateIndices || list.length < candidateIndices.length) candidateIndices = list;
      }
      if (!candidateIndices?.length) continue;
      exactTokenMatch = tokens.length === 1 && tokens[0].length === entry.sourceTerm.length;
    } else {
      chapterText ??= translatedBlocks.map((b) => b.source).join("\n");
      if (!chapterText.includes(entry.sourceTerm)) continue;
    }

    const match = exactTokenMatch ? undefined : sourceTermMatcher(entry.sourceTerm);
    let matchedCount = 0;
    const blockIds: string[] = [];
    const observed = new Map<string, number>();
    let example = "";
    let preparedRuns: PreparedRun[] | undefined;

    const visit = (block: { blockId: string; source: string; lower: string; translated: string }) => {
      if (match && !match(block.source, block.lower)) return;
      if (block.translated.includes(entry.targetTerm)) { matchedCount += 1; return; }
      blockIds.push(block.blockId);
      if (!example) example = block.translated.slice(0, 140);
      preparedRuns ??= prepareVariantRuns(entry.targetTerm);
      for (const term of findRenderingVariants(preparedRuns, block.translated)) {
        observed.set(term, (observed.get(term) ?? 0) + 1);
      }
    };

    if (candidateIndices) {
      for (const idx of candidateIndices) visit(translatedBlocks[idx]);
    } else {
      for (const block of translatedBlocks) visit(block);
    }

    if (!blockIds.length) continue;
    const ranked = Array.from(observed.entries()).sort((a, b) => b[1] - a[1]);
    const repeated = ranked.filter(([, hits]) => hits > 1);
    findings.push({
      sourceTerm: entry.sourceTerm, expectedTargetTerm: entry.targetTerm,
      matchedCount, mismatchedCount: blockIds.length,
      observedTerms: (repeated.length ? repeated : ranked.slice(0, 1)).map(([t]) => t).slice(0, 3),
      blockIds, example,
    });
  }
  return findings.sort((a, b) => b.mismatchedCount - a.mismatchedCount);
}

export function detectTermContradictions(entries: GlossaryEntry[]): TermContradiction[] {
  const byWord = new Map<string, GlossaryEntry[]>();
  for (const entry of activeGlossaryEntries(entries)) {
    const candidates = new Set([...sharedUnits(entry.sourceTerm, true), ...usableAliases(entry).flatMap((a) => sharedUnits(a, true))]);
    for (const word of candidates) {
      const list = byWord.get(word);
      if (list) list.push(entry);
      else byWord.set(word, [entry]);
    }
  }

  const best = new Map<string, TermContradiction>();
  for (const [word, group] of byWord) {
    if (group.length < 2) continue;
    const disagreeing = group.filter((entry) => group.some((other) => other !== entry && entriesDisagree(entry, other)));
    if (disagreeing.length <= 1) continue;
    const key = disagreeing.map((e) => e.id).sort().join("\u0000");
    const held = best.get(key);
    if (!held || word.length > held.word.length) best.set(key, { word, entries: disagreeing });
  }
  return Array.from(best.values()).sort((a, b) => a.word.localeCompare(b.word));
}

export function alignContradictionTarget(entryTarget: string, chosenTarget: string): string {
  if (!chosenTarget || entryTarget === chosenTarget) return entryTarget;
  const entryRuns = scriptRuns(entryTarget, 3);
  const chosenRuns = scriptRuns(chosenTarget, 3);
  let best: { from: string; to: string; dist: number } | undefined;
  for (const a of entryRuns) {
    for (const b of chosenRuns) {
      const len = Math.min(a.length, b.length);
      if (len < Math.max(minRunLength(a, 3), minRunLength(b, 3))) continue;
      const from = a.slice(0, len);
      const to = b.slice(0, len);
      const dist = editDistance(from, to);
      if (dist > 0 && dist <= Math.max(1, Math.floor(len / 3)) && (!best || dist < best.dist)) {
        best = { from, to, dist };
      }
    }
  }
  if (best) return entryTarget.replace(best.from, best.to);
  return entryRuns.length <= 1 && chosenRuns.length <= 1 ? chosenTarget : entryTarget;
}

function entriesDisagree(entry: GlossaryEntry, other: GlossaryEntry): boolean {
  if (!UNSPACED_SCRIPT.test(entry.sourceTerm) && !UNSPACED_SCRIPT.test(other.sourceTerm)) {
    for (const a of scriptRuns(entry.targetTerm, 3)) {
      for (const b of scriptRuns(other.targetTerm, 3)) {
        const len = Math.min(a.length, b.length);
        if (len < Math.max(minRunLength(a, 3), minRunLength(b, 3))) continue;
        const dist = editDistance(a.slice(0, len), b.slice(0, len));
        if (dist > 0 && dist <= Math.max(1, Math.floor(len / 3))) return true;
      }
    }
    return false;
  }

  const shared = longestCommonSubstring(entry.sourceTerm, other.sourceTerm);
  if (shared.length < MIN_SHARED_RENDERING) return false;
  const han = Array.from(shared).filter((ch) => HAN_CHARACTER.test(ch)).length;
  const required = Math.min(Math.max(MIN_SHARED_RENDERING, han), Math.min(entry.targetTerm.length, other.targetTerm.length));
  return longestCommonSubstring(entry.targetTerm, other.targetTerm).length < required;
}

function longestCommonSubstring(left: string, right: string): string {
  let best = "";
  let prev = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    const curr = new Array<number>(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j += 1) {
      if (left[i - 1] === right[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best.length) best = left.slice(i - curr[j], i);
      }
    }
    prev = curr;
  }
  return best;
}

let editBufA = new Int32Array(64);
let editBufB = new Int32Array(64);

function editDistance(left: string, right: string): number {
  const m = left.length, n = right.length;
  if (n + 1 > editBufA.length) {
    editBufA = new Int32Array(n + 16);
    editBufB = new Int32Array(n + 16);
  }
  let prev = editBufA, curr = editBufB;
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const lc = left.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const sub = prev[j - 1] + (lc === right.charCodeAt(j - 1) ? 0 : 1);
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev; prev = curr; curr = tmp;
  }
  return prev[n];
}

export function guessTargetTermInContext(
  sourceTerm: string,
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): string | undefined {
  if (!chapter || !sourceTerm.trim()) return undefined;
  const match = sourceTermMatcher(sourceTerm);
  const naming: string[] = [];
  const rest: string[] = [];
  for (const block of chapter.blocks) {
    const translated = segmentsByBlockId[block.blockId]?.translatedText;
    if (!translated) continue;
    (block.sourceText && match(block.sourceText) ? naming : rest).push(translated);
  }
  if (!naming.length) return undefined;

  const elsewhere = rest.join("\n");
  const counts = new Map<string, number>();
  for (const text of naming) {
    const seen = new Set<string>();
    for (const run of scriptRuns(text, 2)) {
      for (let len = 2; len <= Math.min(6, run.length); len += 1) {
        for (let i = 0; i + len <= run.length; i += 1) seen.add(run.slice(i, i + len));
      }
    }
    for (const candidate of seen) counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
  }

  const required = Math.max(2, Math.ceil(naming.length * 0.6));
  const viable = Array.from(counts.entries()).filter(([c, hits]) => hits >= required && !elsewhere.includes(c));
  if (!viable.length) return undefined;
  const best = Math.max(...viable.map(([, hits]) => hits));
  return viable.filter(([, hits]) => hits >= best * 0.8).sort((a, b) => b[0].length - a[0].length || b[1] - a[1])[0][0];
}

interface PreparedRun { run: string; tolerance: number; minOverlap: number; chars: Set<number>; }

function prepareVariantRuns(expected: string): PreparedRun[] {
  const runs: PreparedRun[] = [];
  for (const run of new Set<string>([expected, ...scriptRuns(expected, 2)])) {
    if (run.length < 2) continue;
    const tolerance = Math.max(1, Math.floor(run.length / 3));
    const chars = new Set<number>();
    for (let i = 0; i < run.length; i += 1) chars.add(run.charCodeAt(i));
    runs.push({ run, tolerance, minOverlap: run.length - tolerance, chars });
  }
  return runs;
}

function findRenderingVariants(runs: PreparedRun[], text: string): string[] {
  const found = new Set<string>();
  for (const { run, tolerance, minOverlap, chars } of runs) {
    const rlen = run.length;
    if (rlen > text.length) continue;
    let overlap = 0;
    for (let k = 0; k < rlen; k += 1) if (chars.has(text.charCodeAt(k))) overlap += 1;
    for (let i = 0; ; i += 1) {
      if (overlap >= minOverlap) {
        const window = text.slice(i, i + rlen);
        if (window !== run && !SENTENCE_BREAK.test(window)) {
          const dist = editDistance(window, run);
          if (dist > 0 && dist <= tolerance) found.add(window);
        }
      }
      if (i + rlen >= text.length) break;
      if (chars.has(text.charCodeAt(i))) overlap -= 1;
      if (chars.has(text.charCodeAt(i + rlen))) overlap += 1;
    }
  }
  return Array.from(found);
}
