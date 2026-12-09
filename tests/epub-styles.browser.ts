import JSZip from "jszip";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ReaderBlock } from "../src/components/ReaderBlock";
import { DEFAULT_SETTINGS, type ChapterRecord, type TranslationSegmentRecord } from "../src/app/types";
import { EpubIngestService } from "../src/services/epub";
import { buildReaderTypographyOverrides } from "../src/services/readerStyles";
import { applyTheme } from "../src/services/utils";
import "../src/styles/fonts.css";
import "../src/styles/global.css";
import "../src/styles/app-shell.css";
import "../src/styles/pages.css";

const report = document.querySelector<HTMLOListElement>("#test-checks")!;
const result = document.querySelector<HTMLElement>("#test-result")!;
const fixtureArea = document.querySelector<HTMLElement>("#test-fixtures")!;
let passed = 0;
let failed = 0;

function check(name: string, run: () => void): void {
  const line = document.createElement("li");
  try {
    run();
    passed += 1;
    line.className = "pass";
    line.textContent = `PASS — ${name}`;
  } catch (error) {
    failed += 1;
    line.className = "fail";
    line.textContent = `FAIL — ${name}: ${error instanceof Error ? error.message : String(error)}`;
  }
  report.append(line);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function element(host: HTMLElement, selector: string): HTMLElement {
  const node = host.querySelector<HTMLElement>(selector);
  assert(node, `Missing ${selector}`);
  return node;
}

function style(host: HTMLElement, selector: string): CSSStyleDeclaration {
  return getComputedStyle(element(host, selector));
}

function equal(actual: string, expected: string, detail: string): void {
  assert(actual === expected, `${detail}: expected ${expected}, received ${actual}`);
}

const prose = `<p id="prose" class="prose comma-target" data-label="alpha,beta">First <em>emphasis</em> and <strong>weight</strong>. Next sentence.</p>
<p id="second" class="second">A second paragraph.</p>
<blockquote id="quote">A quoted passage.</blockquote>`;

async function epub(css: string, bodyClass = "calibre foo"): Promise<File> {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip");
  zip.file("META-INF/container.xml", `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  zip.file("book.opf", `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">style-regression</dc:identifier><dc:title>Style regression</dc:title><dc:language>en</dc:language></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="style" href="style.css" media-type="text/css"/></manifest><spine><itemref idref="chapter"/></spine></package>`);
  zip.file("chapter.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Style regression</title><link rel="stylesheet" href="style.css"/></head><body class="${bodyClass}" dir="ltr" lang="en">${prose}</body></html>`);
  zip.file("style.css", css);
  return new File([await zip.generateAsync({ type: "arraybuffer" })], "style-regression.epub", { type: "application/epub+zip" });
}

async function chapter(file: File): Promise<ChapterRecord> {
  const { chapters } = await new EpubIngestService().ingest(file);
  assert(chapters.length === 1, "Synthetic EPUB should produce one chapter");
  return chapters[0];
}

function translation(ch: ChapterRecord, blockId: string, status: "completed" | "failed"): TranslationSegmentRecord {
  return {
    id: blockId,
    bookId: ch.bookId,
    chapterId: ch.chapterId,
    targetLanguage: "Chinese (Simplified)",
    model: "test",
    promptHash: "test",
    blockId,
    status,
    translatedText: status === "completed" ? "第一句。第二句。" : "",
    error: status === "failed" ? "Synthetic translation error" : undefined,
    updatedAt: new Date(0).toISOString(),
  };
}

async function render(ch: ChapterRecord, ui = false): Promise<HTMLElement> {
  const host = document.createElement("div");
  host.className = "reader-grid";
  fixtureArea.append(host);
  const common = {
    chapterScopeId: ch.chapterId,
    bodyClassName: ch.bodyClassName,
    bodyDir: ch.bodyDir,
    bodyLang: ch.bodyLang,
    onSentenceEnter: () => {},
    onSentenceLeave: () => {},
  };
  const rows = ui ? ["pending", "failed", "review", "note"].map((state) => {
    const block = { ...ch.blocks[0], blockId: `${ch.blocks[0].blockId}::${state}` };
    return createElement(ReaderBlock, {
      ...common, block, key: state,
      translation: state === "pending" ? undefined : translation(ch, block.blockId, state === "failed" ? "failed" : "completed"),
      onRetryBlock: () => {},
      onReviewBlock: () => {},
      reviewNote: state === "note" ? { suggestions: ["A review suggestion."], changed: true, previousText: "Previous translation." } : undefined,
    });
  }) : ch.blocks.map((block) => createElement(ReaderBlock, { ...common, block, key: block.blockId }));
  createRoot(host).render(createElement("div", null,
    createElement("style", null, ch.styleText),
    createElement("style", null, buildReaderTypographyOverrides(ch.chapterId)),
    ...rows,
  ));
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  return host;
}

const source = ".source-pane .reader-block-html";
const pageCss = `html { background: white; color: black; margin: 70px; font-family: "Times New Roman"; }
body.foo { background: white !important; color: black !important; margin: .5em !important; padding: 30px; font-family: "Times New Roman" !important; }
.calibre { text-align: left; }
:root { letter-spacing: 1px; }
body.foo > p { text-indent: 21px; }
html body p.second { border-left: 7px solid rgb(20, 40, 60); }
body :is(p.comma-target, p.second) { border-right: 5px solid rgb(60, 40, 20); }
body [data-label="alpha,beta"] { padding-left: 11px; }
@media (min-width: 1px) { @supports (display: grid) { body.foo p.prose { border-top: 3px solid rgb(30, 60, 90); } } }
body em { background: rgb(240, 220, 180); color: rgb(100, 40, 20); font-style: italic; }
body strong { font-weight: 700; }
body blockquote { background: rgb(220, 230, 240); }`;

async function run(): Promise<void> {
  applyTheme({ ...DEFAULT_SETTINGS, fontFamily: "Georgia, serif", fontSize: 22, lineHeight: 1.8 });
  const fixture = await epub(pageCss);
  const ch = await chapter(fixture);
  const host = await render(ch);

  check("Page styles stay on the synthetic body; inline words and sentence spans gain no margins", () => {
    equal(style(host, source).backgroundColor, "rgba(0, 0, 0, 0)", "Body background");
    equal(style(host, source).marginTop, "0px", "Body margin");
    equal(style(host, source).paddingTop, "0px", "Body padding");
    for (const selector of [`${source} p`, `${source} em`, `${source} .sentence-token`]) {
      const computed = style(host, selector);
      equal(computed.marginLeft, "0px", `${selector} margin-left`);
      equal(computed.marginRight, "0px", `${selector} margin-right`);
    }
    equal(style(host, `${source} p`).backgroundColor, "rgba(0, 0, 0, 0)", "Paragraph background");
  });
  check("Body classes, html body, :root and child combinators retain meaningful formatting", () => {
    equal(style(host, source).textAlign, "left", "Bare .calibre on body");
    equal(style(host, source).letterSpacing, "1px", ":root letter spacing");
    equal(style(host, `${source} #prose`).textIndent, "21px", "body.foo > p indent");
    equal(style(host, `${source} #second`).borderLeftWidth, "7px", "html body p rule");
  });
  check("Selector lists preserve commas inside :is() and quoted attributes", () => {
    equal(style(host, `${source} #prose`).borderRightWidth, "5px", ":is() first selector");
    equal(style(host, `${source} #second`).borderRightWidth, "5px", ":is() second selector");
    equal(style(host, `${source} #prose`).paddingLeft, "11px", "Quoted comma attribute");
    equal(style(host, `${source} #second`).paddingLeft, "0px", "Attribute rule stays selective");
  });
  check("Nested media/supports rules apply inside book content", () => {
    equal(style(host, `${source} #prose`).borderTopWidth, "3px", "Nested @media/@supports border");
  });
  check("Local emphasis, colors and semantic backgrounds survive", () => {
    equal(style(host, `${source} em`).fontStyle, "italic", "Emphasis");
    equal(style(host, `${source} em`).backgroundColor, "rgb(240, 220, 180)", "Local emphasis background");
    equal(style(host, `${source} em`).color, "rgb(100, 40, 20)", "Local emphasis color");
    equal(style(host, `${source} strong`).fontWeight, "700", "Strong weight");
    equal(style(host, `${source} blockquote`).backgroundColor, "rgb(220, 230, 240)", "Quotation background");
  });

  for (const [theme, font, size] of [["paper", "Georgia, serif", 22], ["night", "Arial, sans-serif", 26], ["forest", "Georgia, serif", 20]] as const) {
    applyTheme({ ...DEFAULT_SETTINGS, theme, fontFamily: font, fontSize: size, lineHeight: 1.8 });
    check(`${theme} theme and reader font/size beat important book body defaults`, () => {
      const computed = style(host, source);
      equal(computed.color, getComputedStyle(document.body).color, "Reader theme text color");
      equal(computed.fontFamily, font, "Reader default font");
      equal(computed.fontSize, `${size}px`, "Reader font size");
      equal(style(host, `${source} #prose`).fontFamily, font, "Paragraph inherits reader font");
      equal(style(host, source).backgroundColor, "rgba(0, 0, 0, 0)", "Theme paper stays visible");
    });
  }

  applyTheme({ ...DEFAULT_SETTINGS, fontFamily: "Arial, sans-serif", fontSize: 24 });
  for (const [language, expectedFace] of [["ja", "Hiragino Mincho ProN"], ["zh", "Songti SC"]]) {
    const languageHost = await render({ ...ch, bodyLang: language }, true);
    check(`${language} source and Chinese translation retain their language font stacks`, () => {
      assert(style(languageHost, source).fontFamily.includes(expectedFace), `Missing ${expectedFace} in source font stack`);
      const target = style(languageHost, ".target-pane .reader-block-html");
      assert(target.fontFamily.includes("Songti SC"), "Translation lost its Chinese font stack");
      assert(!target.fontFamily.includes("Arial"), "Custom source font leaked into translation");
      equal(target.fontSize, "23px", "Translation uses its denser text size");
    });
  }

  const uiCss = `* { background: rgb(220, 240, 180); letter-spacing: 9px; }
p, span { margin: 80px !important; font-family: monospace !important; }
button { padding: 90px !important; color: rgb(250, 0, 0) !important; }
.kicker { font-size: 60px !important; }
@media (min-width: 1px) { @supports (display: grid) { .reader-block-review-note { border: 90px solid red !important; } } }`;
  const uiChapter = await chapter(await epub(uiCss));
  const styledUi = await render(uiChapter, true);
  const baselineUi = await render({ ...uiChapter, chapterId: `${uiChapter.chapterId}-baseline`, styleText: "" }, true);
  check("Universal and control selectors cannot reach pending, failure, retry or review UI", () => {
    const selectors = [".reader-block-pending", ".reader-block-pending .kicker", ".reader-block-failure p", ".reader-block-failure button", ".reader-block-review-slot button", ".reader-block-review-note", ".reader-block-review-note li", ".reader-block-review-note button"];
    const properties = ["background-color", "font-family", "font-size", "letter-spacing", "margin-top", "margin-left", "padding-top", "border-top-width", "color"];
    for (const selector of selectors) {
      for (const property of properties) {
        equal(style(styledUi, selector).getPropertyValue(property), style(baselineUi, selector).getPropertyValue(property), `${selector} ${property}`);
      }
    }
  });

  let entered = "";
  const block = ch.blocks[0];
  const interactive = document.createElement("div");
  fixtureArea.append(interactive);
  createRoot(interactive).render(createElement(ReaderBlock, {
    block, chapterScopeId: ch.chapterId, bodyClassName: ch.bodyClassName,
    translation: translation(ch, block.blockId, "completed"),
    activeSentenceId: block.sentenceIds?.[0],
    onSentenceEnter: (id: string) => { entered = id; }, onSentenceLeave: () => {},
  }));
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  check("Sentence hover callbacks and matching source/translation highlights still work", () => {
    const token = element(interactive, ".source-pane .sentence-token");
    token.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    equal(entered, token.dataset.sentenceId!, "Sentence hover callback");
    assert(interactive.querySelector(".source-pane .sentence-token.active"), "Missing active source sentence");
    assert(interactive.querySelector(".target-pane .sentence-token.active"), "Missing active translation sentence");
    const sourceHighlight = style(interactive, ".source-pane .sentence-token.active").backgroundColor;
    assert(sourceHighlight !== "rgba(0, 0, 0, 0)", "Source highlight is invisible");
    equal(style(interactive, ".target-pane .sentence-token.active").backgroundColor, sourceHighlight, "Matching translation highlight");
  });

  const localHover = document.createElement("div");
  fixtureArea.append(localHover);
  createRoot(localHover).render(createElement(ReaderBlock, {
    block, chapterScopeId: ch.chapterId, translation: translation(ch, block.blockId, "completed"),
  }));
  const nextPaint = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  await nextPaint();
  const token = element(localHover, ".source-pane .sentence-token");
  token.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  await nextPaint();
  check("Hover highlights both panes without replacing the selected text", () => {
    assert(token.isConnected && token.classList.contains("active"), "Source token was replaced or missed");
    equal(element(localHover, ".target-pane .sentence-token.active").dataset.sentenceId!,
      token.dataset.sentenceId!, "Matching target sentence");
  });
  token.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: fixtureArea }));
  await nextPaint();
  check("Leaving a paragraph clears both sentence highlights", () => {
    assert(!localHover.querySelector(".sentence-token.active"), "Highlight remained after leaving");
  });

  const replaceSync = CSSStyleSheet.prototype.replaceSync;
  let fallback: ChapterRecord;
  try {
    CSSStyleSheet.prototype.replaceSync = () => { throw new Error("Synthetic unavailable CSSOM"); };
    fallback = await chapter(fixture);
  } finally {
    CSSStyleSheet.prototype.replaceSync = replaceSync;
  }
  const fallbackHost = await render(fallback!, true);
  check("Unavailable CSSOM degrades safely without exposing unscoped book CSS", () => {
    equal(style(fallbackHost, ".reader-block-pending").backgroundColor, "rgba(0, 0, 0, 0)", "Fallback pending background");
    equal(style(fallbackHost, source).marginTop, "0px", "Fallback body margin");
    equal(getComputedStyle(document.body).marginTop, "0px", "Book styles cannot reach the app body");
    equal(style(fallbackHost, `${source} em`).marginLeft, "0px", "Fallback inline margin");
    assert(JSON.stringify(fallback!.blocks.map(({ blockId, sourceText, sentenceIds }) => ({ blockId, sourceText, sentenceIds }))) === JSON.stringify(ch.blocks.map(({ blockId, sourceText, sentenceIds }) => ({ blockId, sourceText, sentenceIds }))), "Styles must not change block or sentence identity");
  });
}

run().catch((error) => check("Harness completes", () => { throw error; })).finally(() => {
  result.dataset.status = failed ? "failed" : "passed";
  result.textContent = `${failed ? "FAIL" : "PASS"} — ${passed} passed, ${failed} failed`;
  document.title = `${failed ? "FAIL" : "PASS"}: EPUB style regressions`;
});
