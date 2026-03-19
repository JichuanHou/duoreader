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

export function splitSentenceSegments(text: string): string[] {
  const input = text.replace(/\r\n/g, "\n");
  const segments: string[] = [];
  let current = "";

  const isBoundaryChar = (char: string): boolean => /[.!?。！？;；]/.test(char);
  const isClosingChar = (char: string): boolean => /["')\]”’》」』】]/.test(char);

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    current += char;

    const next = input[index + 1] ?? "";
    const nextTwo = `${next}${input[index + 2] ?? ""}`;
    const boundaryByPunctuation = isBoundaryChar(char);
    const boundaryByParagraph = char === "\n" && next === "\n";
    const boundaryByClosingPunctuation = isClosingChar(char) && isBoundaryChar(input[index - 1] ?? "");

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

function splitLongestSegment(value: string): [string, string] | null {
  const normalized = value.trim();
  if (normalized.length < 16) {
    return null;
  }

  const splitters = [", ", "，", ": ", "：", " - ", " "];
  for (const splitter of splitters) {
    const parts = value.split(splitter);
    if (parts.length < 2) {
      continue;
    }

    const midpoint = Math.floor(parts.length / 2);
    const left = parts.slice(0, midpoint).join(splitter).trim();
    const right = parts.slice(midpoint).join(splitter).trim();
    if (left && right) {
      return [left.endsWith(" ") ? left : `${left} `, right];
    }
  }

  const middle = Math.floor(value.length / 2);
  return [value.slice(0, middle), value.slice(middle)];
}

export function alignSentenceSegments(text: string, desiredCount: number): string[] {
  if (desiredCount <= 1) {
    return text.trim() ? [text] : [];
  }

  const segments = splitSentenceSegments(text);
  if (!segments.length) {
    return Array.from({ length: desiredCount }, (_, index) => (index === 0 ? text : ""));
  }

  while (segments.length > desiredCount) {
    const tail = segments.pop() ?? "";
    segments[segments.length - 1] = `${segments[segments.length - 1]}${tail}`;
  }

  while (segments.length < desiredCount) {
    const longestIndex = segments.reduce((bestIndex, value, index, array) =>
      value.length > array[bestIndex].length ? index : bestIndex,
    0);
    const split = splitLongestSegment(segments[longestIndex]);
    if (!split) {
      break;
    }
    segments.splice(longestIndex, 1, split[0], split[1]);
  }

  while (segments.length < desiredCount) {
    segments.push("");
  }

  return segments;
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

  const fullText = root.textContent ?? "";
  const sentenceTexts = alignSentenceSegments(fullText, sentenceIds.length);
  const ranges = sentenceTexts.map((text, index) => ({
    id: sentenceIds[index],
    start: sentenceTexts.slice(0, index).join("").length,
    end: sentenceTexts.slice(0, index + 1).join("").length,
  }));

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let currentNode = walker.nextNode();
  while (currentNode) {
    if (currentNode.nodeType === Node.TEXT_NODE && currentNode.textContent) {
      textNodes.push(currentNode as Text);
    }
    currentNode = walker.nextNode();
  }

  let globalOffset = 0;
  for (const textNode of textNodes) {
    const value = textNode.textContent ?? "";
    if (!value) {
      continue;
    }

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
      const sliceText = value.slice(localOffset, sliceEnd);
      const span = document.createElement("span");
      span.className = sentenceClassName(range.id, activeSentenceId);
      span.dataset.sentenceId = range.id;
      span.textContent = sliceText;
      fragment.append(span);
      localOffset = sliceEnd;
    }

    globalOffset += value.length;
    textNode.replaceWith(fragment);
  }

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

  const descriptor = getWrapperDescriptor(input.sourceHtml);
  const sentenceIds = input.sentenceIds?.length ? input.sentenceIds : ["fallback-sentence"];
  const sentenceTexts = alignSentenceSegments(input.translatedText, sentenceIds.length);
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

export function translationKey(input: {
  bookId: string;
  chapterId: string;
  targetLanguage: string;
  model: string;
  promptHash: string;
}): string {
  return [
    input.bookId,
    input.chapterId,
    input.targetLanguage,
    input.model,
    input.promptHash,
  ].join("::");
}
