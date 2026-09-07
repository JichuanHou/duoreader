import type { AppSettings, BlockKind, SentenceToken, ThemeId } from "../app/types";

export function nowIso(): string {
  return new Date().toISOString();
}

export async function sha256Hex(input: ArrayBuffer | string): Promise<string> {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

export function resolvePath(basePath: string, relativePath: string): string {
  if (/^[a-z]+:/i.test(relativePath) || relativePath.startsWith("/")) {
    return relativePath.replace(/^\/+/, "");
  }

  const baseParts = basePath.split("/").slice(0, -1);
  const relativeParts = relativePath.split("/");
  for (const part of relativeParts) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      baseParts.pop();
      continue;
    }
    baseParts.push(part);
  }
  return baseParts.join("/");
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function stripTags(value: string): string {
  const temp = new DOMParser().parseFromString(`<div>${value}</div>`, "text/html");
  return temp.body.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

export function sanitizeInlineHtml(rawHtml: string): string {
  const document = new DOMParser().parseFromString(`<div>${rawHtml}</div>`, "text/html");
  const allowedTags = new Set([
    "A",
    "B",
    "BR",
    "CODE",
    "EM",
    "I",
    "MARK",
    "SMALL",
    "SPAN",
    "STRONG",
    "SUB",
    "SUP",
  ]);

  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return escapeHtml(node.textContent ?? "");
    }

    if (!(node instanceof HTMLElement)) {
      return "";
    }

    if (!allowedTags.has(node.tagName)) {
      return Array.from(node.childNodes).map(walk).join("");
    }

    const attrs: string[] = [];
    if (node.tagName === "A") {
      const href = node.getAttribute("href");
      if (href && !href.toLowerCase().startsWith("javascript:")) {
        attrs.push(` href="${escapeHtml(href)}"`, ' target="_blank"', ' rel="noreferrer"');
      }
    }

    return `<${node.tagName.toLowerCase()}${attrs.join("")}>${Array.from(node.childNodes)
      .map(walk)
      .join("")}</${node.tagName.toLowerCase()}>`;
  };

  return Array.from(document.body.firstElementChild?.childNodes ?? [])
    .map(walk)
    .join("");
}

export function buildTextBlockHtml(tagName: BlockKind, rawHtml: string): string {
  const safeHtml = sanitizeInlineHtml(rawHtml);
  return `<${tagName}>${safeHtml}</${tagName}>`;
}

export function buildTranslatedHtml(tagName: BlockKind, text: string): string {
  if (tagName === "pre") {
    return `<pre>${escapeHtml(text)}</pre>`;
  }
  return `<${tagName}>${escapeHtml(text).replaceAll("\n", "<br />")}</${tagName}>`;
}

/**
 * The dots of an ellipsis, which end nothing. Books typeset it as ". . ." as
 * often as "...", and every one of those dots used to start a new sentence —
 * three phantom sentences the translation has no counterpart for. "…" was
 * already not a boundary, so treating a run of dots the same way is what makes
 * the two languages agree on how many sentences a paragraph has.
 */
function ellipsisDotIndexes(input: string): Set<number> {
  const indexes = new Set<number>();
  for (const match of input.matchAll(/\.(?:[ \t ]*\.)+/g)) {
    const start = match.index ?? 0;
    for (let offset = 0; offset < match[0].length; offset += 1) {
      if (match[0][offset] === ".") {
        indexes.add(start + offset);
      }
    }
  }
  return indexes;
}

export function splitSentenceSegments(text: string): string[] {
  const input = text.replace(/\r\n/g, "\n");
  const segments: string[] = [];
  let current = "";

  const ellipsisDots = ellipsisDotIndexes(input);
  const isBoundaryChar = (char: string): boolean => /[.!?。！？;；]/.test(char);
  const isBoundaryAt = (index: number): boolean =>
    index >= 0 && isBoundaryChar(input[index] ?? "") && !ellipsisDots.has(index);
  const isClosingChar = (char: string): boolean => /["')\]”’》」』】]/.test(char);

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    current += char;

    const next = input[index + 1] ?? "";
    const nextTwo = `${next}${input[index + 2] ?? ""}`;
    const boundaryByPunctuation = isBoundaryAt(index);
    const boundaryByParagraph = char === "\n" && next === "\n";
    const boundaryByClosingPunctuation = isClosingChar(char) && isBoundaryAt(index - 1);

    if (!(boundaryByPunctuation || boundaryByParagraph || boundaryByClosingPunctuation)) {
      continue;
    }

    while (index + 1 < input.length && /\s/.test(input[index + 1]) && nextTwo !== "\n\n") {
      index += 1;
      current += input[index];
    }

    if (current.trim()) {
      segments.push(current);
      current = "";
    }
  }

  if (current.trim()) {
    segments.push(current);
  }

  if (!segments.length && input.trim()) {
    return [input];
  }

  return segments;
}

/** A place the text may be cut, and what it costs to cut there. */
interface BreakCandidate {
  offset: number;
  penalty: number;
}

/** Clause punctuation: a worse cut than a sentence end, better than a space. */
const CLAUSE_BREAK = /[,，、;；:：—–]/;
/**
 * Penalties are in the same units as the positional error — a fraction of the
 * paragraph — so a clause break wins over a sentence end that is more than 8%
 * of the paragraph away from where the cut belongs.
 */
const CLAUSE_PENALTY = 0.08;
const WORD_PENALTY = 0.2;

function collectBreakCandidates(text: string, segments: string[]): BreakCandidate[] {
  const byOffset = new Map<number, number>();
  const consider = (offset: number, penalty: number): void => {
    if (offset <= 0 || offset >= text.length) {
      return;
    }
    const existing = byOffset.get(offset);
    if (existing === undefined || penalty < existing) {
      byOffset.set(offset, penalty);
    }
  };

  let sentenceEnd = 0;
  for (const segment of segments.slice(0, -1)) {
    sentenceEnd += segment.length;
    consider(sentenceEnd, 0);
  }

  for (let index = 1; index < text.length; index += 1) {
    const previous = text[index - 1];
    // The end of a quoted utterance is as good a seam as a clause break, but
    // only when the quote closed something finished — otherwise every English
    // apostrophe ("didn’t") would offer to cut a word in half.
    if (/["”’」』]/.test(previous) && /[.!?。！？…]/.test(text[index - 2] ?? "")) {
      consider(index, CLAUSE_PENALTY);
    } else if (CLAUSE_BREAK.test(previous)) {
      // Start the next part at the word, not at the space after the comma.
      let start = index;
      while (start < text.length && /\s/.test(text[start])) {
        start += 1;
      }
      consider(start, CLAUSE_PENALTY);
    } else if (/\s/.test(previous) && !/\s/.test(text[index])) {
      consider(index, WORD_PENALTY);
    }
  }

  return Array.from(byOffset.entries())
    .map(([offset, penalty]) => ({ offset, penalty }))
    .sort((left, right) => left.offset - right.offset);
}

/** Where each cut would fall if the translation kept the source's proportions. */
function idealOffsets(length: number, desiredCount: number, reference?: string[]): number[] {
  const total = reference?.reduce((sum, segment) => sum + segment.length, 0) ?? 0;
  const offsets: number[] = [];
  let cumulative = 0;
  for (let index = 0; index < desiredCount - 1; index += 1) {
    if (reference && total) {
      cumulative += reference[index].length;
      offsets.push((cumulative / total) * length);
    } else {
      offsets.push(((index + 1) / desiredCount) * length);
    }
  }
  return offsets;
}

/**
 * Picks one candidate per cut, in order, minimising total distance from the
 * ideal positions plus the cost of cutting somewhere weak. Cuts must stay in
 * order, so this is a shortest path over an increasing sequence rather than a
 * per-cut nearest match, which could pick the same break twice.
 */
function chooseCuts(candidates: BreakCandidate[], ideals: number[], length: number): number[] {
  if (!ideals.length || candidates.length < ideals.length) {
    return [];
  }

  const cost = (cut: number, candidate: number): number =>
    Math.abs(candidates[candidate].offset - ideals[cut]) / length + candidates[candidate].penalty;

  const cameFrom: number[][] = [];
  let row = candidates.map((_, candidate) => cost(0, candidate));

  for (let cut = 1; cut < ideals.length; cut += 1) {
    const next = new Array<number>(candidates.length).fill(Number.POSITIVE_INFINITY);
    const from = new Array<number>(candidates.length).fill(-1);
    let bestCost = Number.POSITIVE_INFINITY;
    let bestIndex = -1;
    for (let candidate = 0; candidate < candidates.length; candidate += 1) {
      if (candidate > 0 && row[candidate - 1] < bestCost) {
        bestCost = row[candidate - 1];
        bestIndex = candidate - 1;
      }
      if (bestIndex >= 0) {
        next[candidate] = bestCost + cost(cut, candidate);
        from[candidate] = bestIndex;
      }
    }
    cameFrom.push(from);
    row = next;
  }

  let best = -1;
  for (let candidate = 0; candidate < candidates.length; candidate += 1) {
    if (row[candidate] < (best < 0 ? Number.POSITIVE_INFINITY : row[best])) {
      best = candidate;
    }
  }
  if (best < 0 || !Number.isFinite(row[best])) {
    return [];
  }

  const chosen = [best];
  for (let cut = cameFrom.length - 1; cut >= 0; cut -= 1) {
    chosen.unshift(cameFrom[cut][chosen[0]]);
  }
  return chosen.map((candidate) => candidates[candidate].offset);
}

/**
 * Cuts a text into `desiredCount` parts that line up with the source sentences.
 *
 * The two languages do not punctuate alike — a translator writes 。 where the
 * source had a semicolon, or joins two short sentences — so the number of
 * sentence ends often differs. What does survive translation is roughly where a
 * sentence sits in the paragraph, so each cut is placed at the position the
 * source puts it and then snapped to the nearest real break. Reconciling the
 * count at the end instead, as this used to, shifts every segment after the
 * disagreement and mismatches the panes for the rest of the paragraph.
 */
export function alignSentenceSegments(
  text: string,
  desiredCount: number,
  referenceSegments?: string[],
): string[] {
  if (desiredCount <= 1) {
    return text.trim() ? [text] : [];
  }

  const segments = splitSentenceSegments(text);
  // Both sides broke the same way; there is nothing to reconcile.
  if (segments.length === desiredCount) {
    return segments;
  }
  if (!segments.length) {
    return Array.from({ length: desiredCount }, (_, index) => (index === 0 ? text : ""));
  }

  const reference = referenceSegments?.length === desiredCount ? referenceSegments : undefined;
  const cuts = chooseCuts(
    collectBreakCandidates(text, segments),
    idealOffsets(text.length, desiredCount, reference),
    text.length,
  );
  if (cuts.length !== desiredCount - 1) {
    // Too short to cut this finely. Padding leaves the extra ids unused rather
    // than slicing mid-word to satisfy a count.
    return Array.from({ length: desiredCount }, (_, index) => segments[index] ?? "");
  }

  const bounds = [0, ...cuts, text.length];
  return bounds.slice(0, -1).map((start, index) => text.slice(start, bounds[index + 1]));
}

export function createSentenceTokens(blockId: string, text: string): SentenceToken[] {
  return splitSentenceSegments(text).map((sentence, index) => ({
    id: `${blockId}::s${index}`,
    text: sentence.trim(),
    order: index,
  }));
}

function sentenceClassName(sentenceId: string, activeSentenceId?: string): string {
  return sentenceId === activeSentenceId ? "sentence-token active" : "sentence-token";
}

/** A reading printed above the line, rather than text sitting on it. */
function isInsideRubyAnnotation(node: Node): boolean {
  for (let current = node.parentElement; current; current = current.parentElement) {
    const tagName = current.tagName.toUpperCase();
    if (tagName === "RT" || tagName === "RP") {
      return true;
    }
  }
  return false;
}

export function annotateSourceHtmlWithSentences(
  sourceHtml: string,
  sentenceIds: string[] | undefined,
  activeSentenceId?: string,
): string {
  if (!sentenceIds?.length) {
    return sourceHtml;
  }

  const document = new DOMParser().parseFromString(sourceHtml, "text/html");
  const root = document.body.firstElementChild;
  if (!root) {
    return sourceHtml;
  }

  // Ruby readings are skipped here for the same reason the parser skips them:
  // they are not part of the sentence. Collected first and joined, so the text
  // the offsets are measured against is by construction the text that gets
  // wrapped — counting furigana in one and not the other would slide every
  // highlight along by the length of the readings above it.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      isInsideRubyAnnotation(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const textNodes: Text[] = [];
  let currentNode = walker.nextNode();
  while (currentNode) {
    if (currentNode.nodeType === Node.TEXT_NODE && currentNode.textContent) {
      textNodes.push(currentNode as Text);
    }
    currentNode = walker.nextNode();
  }

  const fullText = textNodes.map((textNode) => textNode.textContent ?? "").join("");
  const ranges = sentenceRanges(alignSentenceSegments(fullText, sentenceIds.length), sentenceIds);

  let globalOffset = 0;
  for (const textNode of textNodes) {
    const value = textNode.textContent ?? "";
    if (!value) {
      continue;
    }

    textNode.replaceWith(wrapSentenceSpans(document, value, globalOffset, ranges, activeSentenceId));
    globalOffset += value.length;
  }

  return root.outerHTML;
}

interface SentenceRange {
  id: string;
  start: number;
  end: number;
}

/** Where each sentence sits in the text it was cut from. */
function sentenceRanges(sentenceTexts: string[], sentenceIds: string[]): SentenceRange[] {
  let offset = 0;
  return sentenceTexts.map((text, index) => {
    const start = offset;
    offset += text.length;
    return { id: sentenceIds[index], start, end: offset };
  });
}

/**
 * Wraps one run of text in the sentence spans covering it, given where that run
 * begins in the whole block. Shared by both columns so a highlight lands on the
 * same sentence on each side.
 */
function wrapSentenceSpans(
  document: Document,
  value: string,
  globalOffset: number,
  ranges: SentenceRange[],
  activeSentenceId?: string,
): DocumentFragment {
  const fragment = document.createDocumentFragment();
  let localOffset = 0;

  while (localOffset < value.length) {
    const range = ranges.find(
      (entry) => globalOffset + localOffset >= entry.start && globalOffset + localOffset < entry.end,
    );
    if (!range) {
      fragment.append(value.slice(localOffset));
      break;
    }

    const sliceEnd = Math.min(value.length, range.end - globalOffset);
    const span = document.createElement("span");
    span.className = sentenceClassName(range.id, activeSentenceId);
    span.dataset.sentenceId = range.id;
    span.textContent = value.slice(localOffset, sliceEnd);
    fragment.append(span);
    localOffset = sliceEnd;
  }

  return fragment;
}

/**
 * The outermost thing still inside the line that this text belongs to: the top
 * of whatever inline wrappers hold it, or the text node itself when the line
 * holds it directly. Nothing between a line and its text can belong to another
 * line, since a second line would have had a tag of its own to be owned by.
 */
function inlineChainTop(node: Text, owner: Element): ChildNode {
  let current: ChildNode = node;
  while (current.parentElement && current.parentElement !== owner) {
    current = current.parentElement;
  }
  return current;
}

/** Tags that stand on their own line, and so mark where one unit of text ends. */
const LINE_LEVEL_TAGS = new Set([
  "P",
  "DIV",
  "BLOCKQUOTE",
  "LI",
  "SECTION",
  "ARTICLE",
  "ASIDE",
  "HEADER",
  "FOOTER",
  "FIGURE",
  "FIGCAPTION",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "UL",
  "OL",
  "MAIN",
  "NAV",
]);

/**
 * Puts the translation into a copy of the source's own markup rather than into
 * a wrapper built from its outermost tag.
 *
 * A block is often more than a paragraph. The letter that begins chapter 4 of
 * When Nietzsche Wept is one blockquote holding four divs — a date, a
 * salutation, a body, a signature — each with the class that ranges it left or
 * right. Rebuilding from the outermost tag alone kept the blockquote and threw
 * the four away, so the translation arrived as a single justified lump while
 * the source beside it kept its shape.
 *
 * The seams are the newlines. The source text carries one per line-level
 * boundary and the model is asked to reproduce them, so when the counts agree
 * each line has a place to go. When they do not — the model merged two lines,
 * or the block has structure the text never recorded — this returns nothing and
 * the flat wrapper is used, because a translation in the wrong compartment
 * reads worse than one in no compartment.
 *
 * Inline markup is deliberately not preserved. Emphasis sits on particular
 * words, and which words carry it after translation is a question about
 * meaning, not offsets: laying it back by position would put italics on
 * whatever happened to land there.
 */
function layTranslationIntoSourceMarkup(input: {
  sourceHtml: string;
  translatedText: string;
  ranges: SentenceRange[];
  activeSentenceId?: string;
}): string | undefined {
  const document = new DOMParser().parseFromString(input.sourceHtml, "text/html");
  const root = document.body.firstElementChild;
  if (!root) {
    return undefined;
  }

  // Text nodes grouped by the line they belong to: the nearest ancestor that
  // stands on its own line, or the block itself for text directly inside it.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      isInsideRubyAnnotation(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const units: { owner: Element; nodes: Text[] }[] = [];
  let currentNode = walker.nextNode();
  while (currentNode) {
    const textNode = currentNode as Text;
    currentNode = walker.nextNode();
    if (!textNode.textContent?.trim()) {
      continue;
    }

    let owner: Element = root;
    for (let node = textNode.parentElement; node && node !== root; node = node.parentElement) {
      if (LINE_LEVEL_TAGS.has(node.tagName.toUpperCase())) {
        owner = node;
        break;
      }
    }

    const last = units[units.length - 1];
    if (last?.owner === owner) {
      last.nodes.push(textNode);
    } else {
      units.push({ owner, nodes: [textNode] });
    }
  }

  const lines: { text: string; start: number }[] = [];
  for (const match of input.translatedText.matchAll(/[^\n]+/g)) {
    lines.push({ text: match[0], start: match.index });
  }

  if (!units.length || units.length !== lines.length) {
    return undefined;
  }

  // Whitespace-only nodes belong to the source's own spacing — the full-width
  // space a paragraph opens with, the gaps between inline runs. None of it
  // describes the translation, and leaving it made a paragraph's indent survive
  // in the one place the book happened to give the space a node of its own.
  // The indent is carried by the block's own flag now, and applied in CSS.
  for (const unit of units) {
    for (const node of Array.from(unit.owner.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()) {
        node.remove();
      }
    }
  }

  units.forEach((unit, index) => {
    const line = lines[index];
    // Placed where the line's inline run begins, not where its first text node
    // does. Those differ whenever the line opens inside emphasis — the chapter's
    // "“Our plan, our view, our need" opens inside an <i> — and dropping the
    // translation at the text node would have set the whole line in italics.
    const anchor = inlineChainTop(unit.nodes[0], unit.owner);
    anchor.parentNode?.insertBefore(
      wrapSentenceSpans(document, line.text, line.start, input.ranges, input.activeSentenceId),
      anchor,
    );
    for (const node of unit.nodes) {
      inlineChainTop(node, unit.owner).remove();
    }
  });

  return root.outerHTML;
}

interface WrapperDescriptor {
  tagName: string;
  attrs: Record<string, string>;
}

function getWrapperDescriptor(sourceHtml: string): WrapperDescriptor {
  const document = new DOMParser().parseFromString(sourceHtml, "text/html");
  const root = document.body.firstElementChild;
  if (!root) {
    return { tagName: "div", attrs: {} };
  }

  const safeAttrs: Record<string, string> = {};
  for (const attr of Array.from(root.attributes)) {
    if (["class", "style", "dir", "lang", "title"].includes(attr.name)) {
      safeAttrs[attr.name] = attr.value;
    }
  }

  return {
    tagName: root.tagName.toLowerCase(),
    attrs: safeAttrs,
  };
}

export function buildTranslatedHtmlWithSentences(input: {
  sourceHtml: string;
  /** The text the sentence ids were cut from, used to place the cuts here. */
  sourceText?: string;
  tagName: string;
  blockKind: BlockKind;
  translatedText: string;
  sentenceIds?: string[];
  activeSentenceId?: string;
}): string {
  if (!input.translatedText) {
    return `<div class="translation-placeholder">Waiting for translation</div>`;
  }

  if (input.blockKind === "pre") {
    return `<pre>${escapeHtml(input.translatedText)}</pre>`;
  }

  if (input.blockKind === "table") {
    const rows = input.translatedText
      .split("\n")
      .map((line) => line.split("\t").map((cell) => cell.trim()))
      .filter((row) => row.some(Boolean));
    if (!rows.length) {
      return `<div class="translation-placeholder">Table translation is empty</div>`;
    }
    return `<table><tbody>${rows
      .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
  }

  const sentenceIds = input.sentenceIds?.length ? input.sentenceIds : ["fallback-sentence"];
  const sentenceTexts = alignSentenceSegments(
    input.translatedText,
    sentenceIds.length,
    input.sourceText ? splitSentenceSegments(input.sourceText) : undefined,
  );

  const structured = layTranslationIntoSourceMarkup({
    sourceHtml: input.sourceHtml,
    translatedText: input.translatedText,
    ranges: sentenceRanges(sentenceTexts, sentenceIds),
    activeSentenceId: input.activeSentenceId,
  });
  if (structured) {
    return structured;
  }

  const descriptor = getWrapperDescriptor(input.sourceHtml);
  const innerHtml = sentenceTexts
    .map((sentence, index) => {
      const sentenceId = sentenceIds[index];
      return `<span class="${sentenceClassName(sentenceId, input.activeSentenceId)}" data-sentence-id="${escapeHtml(
        sentenceId,
      )}">${escapeHtml(sentence).replaceAll("\n", "<br />")}</span>`;
    })
    .join("");

  const allowedTags = new Set([
    "p",
    "blockquote",
    "li",
    "div",
    "section",
    "article",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "figure",
  ]);
  const tagName = allowedTags.has(descriptor.tagName) ? descriptor.tagName : "p";
  const attrs = Object.entries(descriptor.attrs)
    .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`)
    .join("");
  return `<${tagName}${attrs}>${innerHtml}</${tagName}>`;
}

export function createObjectUrl(blob: Blob): string {
  return URL.createObjectURL(blob);
}

export function humanBytes(value: number): string {
  if (value < 1024) {
    return `${value} B`;
  }
  const units = ["KB", "MB", "GB"];
  let current = value / 1024;
  let index = 0;
  while (current >= 1024 && index < units.length - 1) {
    current /= 1024;
    index += 1;
  }
  return `${current.toFixed(1)} ${units[index]}`;
}

export function isThemeId(value: string): value is ThemeId {
  return value === "paper" || value === "night" || value === "forest";
}

export function applyTheme(settings: AppSettings): void {
  document.body.dataset.theme = settings.theme;
  document.body.style.setProperty("--reader-font-size", `${settings.fontSize}px`);
  document.body.style.setProperty("--reader-font-family", settings.fontFamily);
  document.body.style.setProperty("--reader-line-height", String(settings.lineHeight));
  document.body.style.setProperty("--reader-page-padding", `${settings.pagePadding}px`);
}

export function chapterStorageId(bookId: string, chapterId: string): string {
  return `${bookId}::${chapterId}`;
}

/**
 * What identifies a translation: the book, the chapter, and the language it is
 * in. Deliberately not the model or the prompt. Those are global settings a
 * reader changes for reasons that have nothing to do with the book — a cheaper
 * model, a newer one, a typo fixed in the prompt — and keying on them meant
 * every such change emptied the whole library on screen while the old
 * translations sat in the database under a key nothing could name again, so
 * they could be neither read nor deleted. Both are still stamped on every
 * segment, so a translation can say what produced it.
 */
export function translationKey(input: {
  bookId: string;
  chapterId: string;
  targetLanguage: string;
}): string {
  return [input.bookId, input.chapterId, input.targetLanguage].join("::");
}
