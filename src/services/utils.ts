import type { AppSettings, BlockKind, TranslationKey } from "../app/types";
import { isBookFontFamily } from "./readerStyles";

export const nowIso = (): string => new Date().toISOString();

export async function sha256Hex(input: ArrayBuffer | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, "0")).join("");
}

export const stripFragment = (href: string): string => href.split("#", 1)[0];

export function safeDecode(value: string): string {
  if (!value) return "";
  try { return decodeURIComponent(value); } catch { return value; }
}

export function resolvePath(basePath: string, relativePath: string): string {
  if (/^[a-z]+:/i.test(relativePath) || relativePath.startsWith("/")) return relativePath.replace(/^\/+/, "");
  const baseParts = basePath.split("/").slice(0, -1);
  for (const part of relativePath.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") baseParts.pop();
    else baseParts.push(part);
  }
  return baseParts.join("/");
}

export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function splitSentenceSegments(text: string): string[] {
  const input = text.replace(/\r\n/g, "\n");
  const ellipsisDots = new Set<number>();
  for (const m of input.matchAll(/\.(?:[ \t\u00a0]*\.)+/g)) {
    const base = m.index ?? 0;
    for (let i = 0; i < m[0].length; i += 1) if (m[0][i] === ".") ellipsisDots.add(base + i);
  }

  const segments: string[] = [];
  const stops = /[.!?。！？;；]|\n(?=\n)|["')\]”’》」』】]/g;
  const punct = /[.!?。！？;；]/;
  let start = 0;
  for (let m: RegExpExecArray | null; (m = stops.exec(input)); ) {
    const { index, 0: ch } = m;
    if (ellipsisDots.has(index)) continue;
    if (ch !== "\n" && !punct.test(ch) && !(index > 0 && punct.test(input[index - 1]) && !ellipsisDots.has(index - 1))) continue;

    let end = index + 1;
    if (!input.startsWith("\n\n", end)) while (end < input.length && /\s/.test(input[end])) end += 1;
    const segment = input.slice(start, end);
    if (segment.trim()) {
      segments.push(segment);
      start = end;
    }
    stops.lastIndex = end;
  }
  const tail = input.slice(start);
  if (tail.trim()) segments.push(tail);
  return segments;
}

interface BreakCandidate { offset: number; penalty: number }
interface SentenceRange { id: string; start: number; end: number }

const CLAUSE_BREAK = /[,，、;；:：—–]/;
const CLAUSE_PENALTY = 0.08;
const WORD_PENALTY = 0.2;

function collectBreakCandidates(text: string, segments: string[]): BreakCandidate[] {
  const byOffset = new Map<number, number>();
  const consider = (offset: number, penalty: number): void => {
    if (offset <= 0 || offset >= text.length) return;
    const existing = byOffset.get(offset);
    if (existing === undefined || penalty < existing) byOffset.set(offset, penalty);
  };

  let sentenceEnd = 0;
  for (const segment of segments.slice(0, -1)) consider((sentenceEnd += segment.length), 0);

  for (let i = 1; i < text.length; i += 1) {
    const prev = text[i - 1];
    if (/["”’」』]/.test(prev) && /[.!?。！？…]/.test(text[i - 2] ?? "")) {
      consider(i, CLAUSE_PENALTY);
    } else if (CLAUSE_BREAK.test(prev)) {
      let start = i;
      while (start < text.length && /\s/.test(text[start])) start += 1;
      consider(start, CLAUSE_PENALTY);
    } else if (/\s/.test(prev) && !/\s/.test(text[i])) {
      consider(i, WORD_PENALTY);
    }
  }
  return Array.from(byOffset, ([offset, penalty]) => ({ offset, penalty })).sort((a, b) => a.offset - b.offset);
}

function chooseCuts(candidates: BreakCandidate[], ideals: number[], length: number): number[] {
  if (!ideals.length || candidates.length < ideals.length) return [];
  const cost = (cut: number, c: number) => Math.abs(candidates[c].offset - ideals[cut]) / length + candidates[c].penalty;
  const cameFrom: number[][] = [];
  let row = candidates.map((_, c) => cost(0, c));

  for (let cut = 1; cut < ideals.length; cut += 1) {
    const next = new Array<number>(candidates.length).fill(Infinity);
    const from = new Array<number>(candidates.length).fill(-1);
    let bestCost = Infinity;
    let bestIndex = -1;
    for (let c = 0; c < candidates.length; c += 1) {
      if (c > 0 && row[c - 1] < bestCost) {
        bestCost = row[c - 1];
        bestIndex = c - 1;
      }
      if (bestIndex >= 0) {
        next[c] = bestCost + cost(cut, c);
        from[c] = bestIndex;
      }
    }
    cameFrom.push(from);
    row = next;
  }

  let best = -1;
  for (let c = 0; c < candidates.length; c += 1) if (row[c] < (best < 0 ? Infinity : row[best])) best = c;
  if (best < 0 || !Number.isFinite(row[best])) return [];

  const chosen = [best];
  for (let cut = cameFrom.length - 1; cut >= 0; cut -= 1) chosen.unshift(cameFrom[cut][chosen[0]]);
  return chosen.map((c) => candidates[c].offset);
}

export function alignSentenceSegments(text: string, desiredCount: number, referenceSegments?: string[]): string[] {
  if (desiredCount <= 1) return text.trim() ? [text] : [];
  const segments = splitSentenceSegments(text);
  if (segments.length === desiredCount) return segments;
  if (!segments.length) return Array.from({ length: desiredCount }, (_, i) => (i === 0 ? text : ""));

  const ref = referenceSegments?.length === desiredCount ? referenceSegments : undefined;
  const total = ref?.reduce((sum, s) => sum + s.length, 0) ?? 0;
  let cumulative = 0;
  const ideals = Array.from({ length: desiredCount - 1 }, (_, i) =>
    ref && total ? ((cumulative += ref[i].length) / total) * text.length : ((i + 1) / desiredCount) * text.length,
  );
  const cuts = chooseCuts(collectBreakCandidates(text, segments), ideals, text.length);
  if (cuts.length !== desiredCount - 1) return Array.from({ length: desiredCount }, (_, i) => segments[i] ?? "");
  const bounds = [0, ...cuts, text.length];
  return bounds.slice(0, -1).map((start, i) => text.slice(start, bounds[i + 1]));
}

export function createSentenceIds(blockId: string, text: string): string[] {
  return splitSentenceSegments(text).map((_, i) => `${blockId}::s${i}`);
}

const RUBY_ANNOTATIONS = new Set(["RT", "RP"]);
const LINE_LEVEL_TAGS = new Set([
  "P", "DIV", "BLOCKQUOTE", "LI", "SECTION", "ARTICLE", "ASIDE", "HEADER", "FOOTER", "FIGURE",
  "FIGCAPTION", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "MAIN", "NAV",
]);
const WRAPPER_TAGS = new Set(["p", "blockquote", "li", "div", "section", "article", "h1", "h2", "h3", "h4", "h5", "h6", "figure"]);
const WRAPPER_ATTRIBUTES = new Set(["class", "style", "dir", "lang", "title"]);

const sentenceClassName = (id: string, activeId?: string) => (id === activeId ? "sentence-token active" : "sentence-token");

function nearestAncestor(node: Node, tags: ReadonlySet<string>, boundary?: Element): Element | undefined {
  for (let p = node.parentElement; p && p !== boundary; p = p.parentElement) {
    if (tags.has(p.tagName.toUpperCase())) return p;
  }
}

function proseNodes(root: Element): Text[] {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent && !nearestAncestor(node, RUBY_ANNOTATIONS)) nodes.push(node as Text);
  }
  return nodes;
}

function sentenceRanges(sentenceTexts: string[], sentenceIds: string[]): SentenceRange[] {
  let offset = 0;
  return sentenceTexts.map((text, i) => ({ id: sentenceIds[i], start: offset, end: (offset += text.length) }));
}

let htmlTemplate: HTMLTemplateElement | undefined;
function parseHtmlRoot(html: string): Element | null {
  if (typeof document !== "undefined") {
    htmlTemplate ??= document.createElement("template");
    htmlTemplate.innerHTML = html;
    return htmlTemplate.content.firstElementChild;
  }
  return new DOMParser().parseFromString(html, "text/html").body.firstElementChild;
}

function wrapSentenceSpans(
  doc: Document, value: string, globalOffset: number, ranges: SentenceRange[], activeSentenceId?: string,
): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  let rangeIdx = 0;
  for (let localOffset = 0; localOffset < value.length; ) {
    const pos = globalOffset + localOffset;
    while (rangeIdx < ranges.length && ranges[rangeIdx].end <= pos) rangeIdx += 1;
    const range = rangeIdx < ranges.length && pos >= ranges[rangeIdx].start ? ranges[rangeIdx] : undefined;
    if (!range) {
      fragment.append(value.slice(localOffset));
      break;
    }
    const sliceEnd = Math.min(value.length, range.end - globalOffset);
    const span = doc.createElement("span");
    span.className = sentenceClassName(range.id, activeSentenceId);
    span.dataset.sentenceId = range.id;
    span.textContent = value.slice(localOffset, sliceEnd);
    fragment.append(span);
    localOffset = sliceEnd;
  }
  return fragment;
}

function inlineChainTop(node: Text, owner: Element): ChildNode {
  let current: ChildNode = node;
  while (current.parentElement && current.parentElement !== owner) current = current.parentElement;
  return current;
}

export function annotateSourceHtmlWithSentences(sourceHtml: string, sentenceIds?: string[], activeSentenceId?: string): string {
  if (!sentenceIds?.length) return sourceHtml;
  const root = parseHtmlRoot(sourceHtml);
  if (!root) return sourceHtml;
  const doc = root.ownerDocument;

  const textNodes = proseNodes(root);
  const fullText = textNodes.map((n) => n.textContent ?? "").join("");
  const ranges = sentenceRanges(alignSentenceSegments(fullText, sentenceIds.length), sentenceIds);
  let globalOffset = 0;
  for (const textNode of textNodes) {
    const value = textNode.data;
    textNode.replaceWith(wrapSentenceSpans(doc, value, globalOffset, ranges, activeSentenceId));
    globalOffset += value.length;
  }
  return root.outerHTML;
}

function layTranslationIntoSourceMarkup(
  root: Element, translatedText: string, ranges: SentenceRange[], activeSentenceId?: string,
): string | undefined {
  const units: { owner: Element; nodes: Text[] }[] = [];
  for (const textNode of proseNodes(root)) {
    if (!textNode.data.trim()) continue;
    const owner = nearestAncestor(textNode, LINE_LEVEL_TAGS, root) ?? root;
    const last = units[units.length - 1];
    if (last?.owner === owner) last.nodes.push(textNode);
    else units.push({ owner, nodes: [textNode] });
  }

  const lines = Array.from(translatedText.matchAll(/[^\n]+/g), (m) => ({ text: m[0], start: m.index }));
  if (!units.length || units.length !== lines.length) return undefined;

  for (const unit of units) {
    for (const node of Array.from(unit.owner.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()) node.remove();
    }
  }
  units.forEach((unit, i) => {
    const anchor = inlineChainTop(unit.nodes[0], unit.owner);
    anchor.parentNode?.insertBefore(
      wrapSentenceSpans(root.ownerDocument, lines[i].text, lines[i].start, ranges, activeSentenceId),
      anchor,
    );
    for (const node of unit.nodes) inlineChainTop(node, unit.owner).remove();
  });
  return root.outerHTML;
}

export function buildTranslatedHtmlWithSentences(input: {
  sourceHtml: string; sourceText?: string; tagName?: string; blockKind: BlockKind;
  translatedText: string; sentenceIds?: string[]; activeSentenceId?: string;
}): string {
  if (!input.translatedText) return `<div class="translation-placeholder">Waiting for translation</div>`;
  if (input.blockKind === "pre") return `<pre>${escapeHtml(input.translatedText)}</pre>`;
  if (input.blockKind === "table") {
    const rows = input.translatedText.split("\n").map((l) => l.split("\t").map((c) => c.trim())).filter((r) => r.some(Boolean));
    if (!rows.length) return `<div class="translation-placeholder">Table translation is empty</div>`;
    return `<table><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  }

  const sentenceIds = input.sentenceIds?.length ? input.sentenceIds : ["fallback-sentence"];
  const sentenceTexts = alignSentenceSegments(
    input.translatedText,
    sentenceIds.length,
    input.sourceText ? splitSentenceSegments(input.sourceText) : undefined,
  );
  const root = parseHtmlRoot(input.sourceHtml);
  const structured = root && layTranslationIntoSourceMarkup(root, input.translatedText, sentenceRanges(sentenceTexts, sentenceIds), input.activeSentenceId);
  if (structured) return structured;

  const innerHtml = sentenceTexts
    .map((sentence, i) => `<span class="${sentenceClassName(sentenceIds[i], input.activeSentenceId)}" data-sentence-id="${escapeHtml(sentenceIds[i])}">${escapeHtml(sentence).replaceAll("\n", "<br />")}</span>`)
    .join("");
  const sourceTag = root?.tagName.toLowerCase() ?? "div";
  const tagName = WRAPPER_TAGS.has(sourceTag) ? sourceTag : "p";
  const attrs = Array.from(root?.attributes ?? [])
    .filter((a) => WRAPPER_ATTRIBUTES.has(a.name))
    .map((a) => ` ${a.name}="${escapeHtml(a.value)}"`)
    .join("");
  return `<${tagName}${attrs}>${innerHtml}</${tagName}>`;
}

export function applyTheme(settings: AppSettings): void {
  const useBookFont = isBookFontFamily(settings.fontFamily);
  const isSans = !useBookFont && /\bsans-serif\s*$/i.test(settings.fontFamily);
  document.body.dataset.theme = settings.theme;
  document.body.style.setProperty("--reader-font-size", `${settings.fontSize}px`);
  document.body.style.setProperty("--reader-font-family", useBookFont ? "var(--font-body)" : settings.fontFamily);
  document.body.style.setProperty("--reader-cjk-font-family", isSans ? "var(--font-cjk-sans)" : "var(--font-cjk)");
  document.body.style.setProperty("--reader-line-height", String(settings.lineHeight));
  document.body.style.setProperty("--reader-page-padding", `${settings.pagePadding}px`);
  document.body.style.setProperty("--reader-paragraph-gap", `${settings.paragraphSpacing ?? 28}px`);
}

export const chapterStorageId = (bookId: string, chapterId: string): string => `${bookId}::${chapterId}`;
export const translationKey = (input: TranslationKey): string => [input.bookId, input.chapterId, input.targetLanguage].join("::");
