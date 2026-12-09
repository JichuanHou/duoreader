import JSZip from "jszip";
import type { BookRecord, ChapterRecord, NormalizedBlock, TocItem } from "../app/types";
import { chapterStorageId, createSentenceIds, escapeHtml, resolvePath, stripFragment, sha256Hex } from "./utils";
import { scopeEpubCssText } from "./epubStyles";

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string[];
}

interface ParsedPackage {
  title: string;
  author: string;
  language?: string;
  coverDataUrl?: string;
  spine: ManifestItem[];
  tocItems: TocItem[];
}

const TEXTUAL_MEDIA_TYPES = new Set(["application/xhtml+xml", "text/html"]);
const CONTAINER_PATH = "META-INF/container.xml";
const BLOCK_KINDS = new Set([
  "p", "blockquote", "pre", "img", "hr", "table", "li", "h1", "h2", "h3", "h4", "h5", "h6", "figure",
]);
function isBlockKind(tag: string): tag is NormalizedBlock["kind"] {
  return BLOCK_KINDS.has(tag);
}
const BLOCK_TAGS = new Set([...Array.from(BLOCK_KINDS, tag => tag.toUpperCase()), "SVG"]);
const CONTAINER_TAGS = new Set(["BODY", "SECTION", "ARTICLE", "DIV", "MAIN", "NAV", "UL", "OL", "ASIDE", "HEADER", "FOOTER"]);
const DISCARD_TAGS = new Set([
  "SCRIPT", "NOSCRIPT", "IFRAME", "OBJECT", "EMBED", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT",
  "META", "BASE", "LINK", "STYLE",
]);
const STRUCTURAL_TAGS = new Set([...BLOCK_TAGS, ...CONTAINER_TAGS]);
const NON_SPLITTABLE_TAGS = new Set(["PRE", "TABLE"]);
const LINE_BREAK_MARKER = "\u0000";

/**
 * Bumped whenever block normalization or scoped book styles change. Chapters
 * stored by an older parser are re-ingested from the archived EPUB blob on the
 * next reader open.
 * Block ids are derived from position, so a bump that leaves the chapters
 * themselves alone keeps every cached translation; only the blocks and their
 * sentence ids are rebuilt.
 *
 * A bump that changes which documents make up a chapter does not: translations
 * are stored under the chapter they were made for, and a chapter that no longer
 * exists takes them with it. Version 10 is such a bump, which is why re-ingest
 * sweeps what it supersedes rather than writing over it.
 */
export const PARSER_VERSION = 11;

export class EpubIngestService {
  async ingest(file: File): Promise<{ book: BookRecord; chapters: ChapterRecord[] }> {
    if (!file.name.toLowerCase().endsWith(".epub")) {
      throw new Error("Only .epub files are supported.");
    }

    const buffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buffer);
    const bookId = (await sha256Hex(buffer)).slice(0, 24);
    const parsedPackage = await parsePackage(zip, bookId);
    const chapters = await parseChapters(zip, bookId, parsedPackage);
    const now = new Date().toISOString();
    const book: BookRecord = {
      id: bookId,
      fileName: file.name,
      fileSize: file.size,
      fileBlob: file,
      title: parsedPackage.title || file.name.replace(/\.epub$/i, ""),
      author: parsedPackage.author || "Unknown author",
      language: parsedPackage.language,
      coverDataUrl: parsedPackage.coverDataUrl,
      toc: parsedPackage.tocItems,
      createdAt: now,
      updatedAt: now,
    };
    return { book, chapters };
  }
}

async function parsePackage(zip: JSZip, bookId: string): Promise<ParsedPackage> {
  const container = zip.file(CONTAINER_PATH);
  if (!container) {
    throw new Error("EPUB container.xml is missing.");
  }

  const containerDoc = new DOMParser().parseFromString(await container.async("text"), "application/xml");
  const rootFile = findFirstByLocalName(containerDoc, "rootfile");
  const opfPath = rootFile?.getAttribute("full-path");
  if (!opfPath) {
    throw new Error("Unable to locate the EPUB package document.");
  }

  const opfEntry = zip.file(opfPath);
  if (!opfEntry) {
    throw new Error("The EPUB package document could not be read.");
  }

  const opfDoc = new DOMParser().parseFromString(await opfEntry.async("text"), "application/xml");
  const metadata = findFirstByLocalName(opfDoc, "metadata");
  const title = findFirstChildByLocalName(metadata, "title")?.textContent?.trim() ?? "";
  const author = findFirstChildByLocalName(metadata, "creator")?.textContent?.trim() ?? "";
  const language = findFirstChildByLocalName(metadata, "language")?.textContent?.trim() ?? undefined;

  const manifest = new Map<string, ManifestItem>();
  findAllByLocalName(opfDoc, "item")
    .filter((item) => item.parentElement?.localName === "manifest")
    .forEach((item) => {
      const id = item.getAttribute("id");
      const href = item.getAttribute("href");
      const mediaType = item.getAttribute("media-type");
      if (!id || !href || !mediaType) {
        return;
      }

      manifest.set(id, {
        id,
        href: resolvePath(opfPath, href),
        mediaType,
        properties: item.getAttribute("properties")?.split(/\s+/).filter(Boolean) ?? [],
      });
    });

  const coverDataUrl = await extractCover(zip, opfDoc, manifest);
  const spineItems: ManifestItem[] = [];
  for (const ref of findAllByLocalName(opfDoc, "itemref")) {
    if (ref.parentElement?.localName !== "spine") continue;
    const item = manifest.get(ref.getAttribute("idref") ?? "");
    if (item && TEXTUAL_MEDIA_TYPES.has(item.mediaType)) spineItems.push(item);
  }

  const tocItems = await parseToc(zip, manifest, spineItems, bookId);
  return {
    title, author, language, coverDataUrl, spine: spineItems, tocItems,
  };
}

async function extractCover(
  zip: JSZip,
  opfDoc: Document,
  manifest: Map<string, ManifestItem>,
): Promise<string | undefined> {
  const metadata = findFirstByLocalName(opfDoc, "metadata");
  const coverId =
    findAllByLocalName(metadata, "meta")
      .find((meta) => meta.getAttribute("name") === "cover")
      ?.getAttribute("content") ??
    Array.from(manifest.values()).find((item) => item.properties.includes("cover-image"))?.id;

  const cover = coverId ? manifest.get(coverId) : undefined;
  return cover && zipAssetToDataUrl(zip, cover.href, cover.mediaType);
}

async function parseToc(
  zip: JSZip,
  manifest: Map<string, ManifestItem>,
  spineItems: ManifestItem[],
  bookId: string,
): Promise<TocItem[]> {
  const items = Array.from(manifest.values());
  const navItem = items.find(item => item.properties.includes("nav")) ?? items.find(item => item.mediaType.includes("ncx"));
  const entry = navItem && zip.file(navItem.href);
  if (!navItem || !entry) return [];

  const spine = new Map(spineItems.map((item, index) => [
    stripFragment(item.href), chapterIdFromHref(bookId, item.href, index),
  ]));
  const ncx = navItem.mediaType.includes("ncx");
  const doc = new DOMParser().parseFromString(await entry.async("text"), ncx ? "application/xml" : "application/xhtml+xml");
  const links = ncx ? findAllByLocalName(doc, "navPoint") : tocAnchors(doc);
  const claimed = new Set<string>();
  const result: TocItem[] = [];
  for (const link of links) {
    const href = ncx ? findFirstChildByLocalName(link, "content")?.getAttribute("src") : link.getAttribute("href");
    const label = (ncx ? findFirstByLocalName(link, "text") : link)?.textContent?.trim();
    if (!href || !label) continue;
    const path = stripFragment(resolvePath(navItem.href, href));
    const chapterId = spine.get(path);
    // A second link into the same document is a heading within the chapter.
    if (!chapterId || claimed.has(path)) continue;
    claimed.add(path);
    result.push({ id: `${chapterId}-toc`, chapterId, label, order: result.length });
  }
  return result;
}

function tocAnchors(doc: Document): Element[] {
  const nav = doc.querySelector('nav[epub\\:type="toc"]') ?? doc.querySelector('nav[role="doc-toc"]') ?? doc.querySelector("nav");
  return Array.from(nav?.querySelectorAll("a") ?? []);
}

/** The documents one chapter is made of, and the name the book gives it. */
interface SpineGroup {
  lead: ManifestItem;
  leadIndex: number;
  title: string;
  items: ManifestItem[];
}

/** Start a chapter at each TOC entry. Between entries, plates and continuation files
 * belong to the preceding chapter. Before the first entry, group the front matter.
 * Beyond the last entry, or with no TOC, keep one chapter per spine document. */
function groupSpine(bookId: string, parsedPackage: ParsedPackage): SpineGroup[] {
  const titleByChapterId = new Map(
    parsedPackage.tocItems.map((item) => [item.chapterId, item.label]),
  );
  const titleAt = (item: ManifestItem, index: number): string | undefined =>
    titleByChapterId.get(chapterIdFromHref(bookId, item.href, index));

  const lastNamed = parsedPackage.spine.reduce(
    (last, item, index) => (titleAt(item, index) === undefined ? last : index),
    -1,
  );

  const groups: SpineGroup[] = [];
  parsedPackage.spine.forEach((item, index) => {
    const title = titleAt(item, index);
    // Documents ahead of the first named one — a cover, a colophon — are their
    // own untitled chapter rather than a prologue to the first story.
    if (title !== undefined || index > lastNamed || !groups.length) {
      groups.push({ lead: item, leadIndex: index, title: title ?? "", items: [item] });
      return;
    }
    groups[groups.length - 1].items.push(item);
  });

  return groups;
}

async function parseChapters(
  zip: JSZip,
  bookId: string,
  parsedPackage: ParsedPackage,
): Promise<ChapterRecord[]> {
  const groups = groupSpine(bookId, parsedPackage);
  const sheets = new Map<string, Promise<string>>();
  const chapters: ChapterRecord[] = [];
  // Overlap archive reads while bounding the number of live chapter DOMs.
  const concurrency = 4;
  for (let start = 0; start < groups.length; start += concurrency) {
    const batch = await Promise.all(groups.slice(start, start + concurrency).map((group, offset) =>
      parseChapter(zip, bookId, group, start + offset, sheets),
    ));
    for (const chapter of batch) if (chapter) chapters.push(chapter);
  }
  return chapters;
}

async function parseChapter(
  zip: JSZip, bookId: string, group: SpineGroup, order: number, sheets: Map<string, Promise<string>>,
): Promise<ChapterRecord | undefined> {
  // Built from where the chapter starts in the spine, not from its position
  // among the chapters, so the id survives a book gaining a plate.
  const chapterId = chapterIdFromHref(bookId, group.lead.href, group.leadIndex);
  const seenStyles = new Set<string>();
  const styleChunks: string[] = [];
  const blocks: NormalizedBlock[] = [];
  let body: { className?: string; style?: string; dir?: string; lang?: string } | undefined;

  for (const item of group.items) {
    const entry = zip.file(item.href);
    if (!entry) {
      continue;
    }

    const html = await entry.async("text");
    const document = new DOMParser().parseFromString(html, "application/xhtml+xml");
    const styleText = await collectChapterStyles(zip, item.href, chapterId, document, seenStyles, sheets);
    if (styleText) {
      styleChunks.push(styleText);
    }
    await sanitizeChapterDocument(document, zip, item.href);
    // The chapter's own attributes are the ones it opens with; a plate
    // halfway through does not get to restate them.
    body ??= {
      className: document.body?.getAttribute("class") ?? undefined,
      style: document.body?.getAttribute("style") ?? undefined,
      dir: document.body?.getAttribute("dir") ?? undefined,
      lang:
        document.body?.getAttribute("lang") ??
        document.body?.getAttribute("xml:lang") ??
        undefined,
    };
    blocks.push(...normalizeChapter(document.body, item.href));
  }

  if (!body) {
    return undefined;
  }

  return {
    id: chapterStorageId(bookId, chapterId),
    bookId,
    chapterId,
    href: group.lead.href,
    // Whatever the book calls it, or nothing. A chapter the contents do not
    // name is reachable by turning the page and absent from the list.
    title: group.title,
    order,
    styleText: styleChunks.join("\n"),
    bodyClassName: body.className,
    bodyStyle: body.style,
    bodyDir: body.dir,
    bodyLang: resolveChapterLanguage(body.lang, blocks),
    // Renumbered across the chapter: each document counts its own blocks
    // from zero, and the ordinal is the block's place in what is read.
    blocks: blocks.length
      ? blocks.map((block, index) => ({ ...block, order: index }))
      : createEmptyChapter(order),
    parserVersion: PARSER_VERSION,
  };
}

/** Kana. No Chinese or Korean text contains it, which is what makes it decisive. */
const KANA = /[぀-ゟ゠-ヿ]/;

/**
 * Which language the chapter is actually in, which is what decides the face it
 * is set in — the same character is drawn differently in a Japanese and a
 * Chinese one, and a reader of the original notices.
 *
 * The body's own attribute is taken as given, except where the text carries
 * kana and the attribute does not say Japanese. Metadata is not always right:
 * this shelf holds a Japanese light novel whose package declares zh-CN, and
 * believing it would set the whole book in Chinese letterforms. Kana settles
 * it in the other direction with no room for argument.
 */
function resolveChapterLanguage(
  declared: string | undefined,
  blocks: NormalizedBlock[],
): string | undefined {
  if (declared?.toLowerCase().startsWith("ja")) {
    return declared;
  }
  return blocks.some((block) => KANA.test(block.sourceText)) ? "ja" : declared;
}

function createEmptyChapter(order: number): NormalizedBlock[] {
  return [
    {
      blockId: `empty-${order}`,
      kind: "p",
      tagName: "p",
      sourceHtml: "<p>This chapter does not contain readable text blocks.</p>",
      sourceText: "This chapter does not contain readable text blocks.",
      translatable: true,
      order: 0,
      sentenceIds: [`empty-${order}::s0`],
    },
  ];
}

/**
 * The chapter's CSS, scoped to it.
 *
 * `seen` runs across every document in the chapter. A book that links one
 * stylesheet from each of its files used to be read one file per chapter, so
 * each copy landed in a chapter of its own; gathered into chapters, the same
 * sheet would arrive once per document and a chapter of nine files would carry
 * nine identical copies of it.
 */
async function collectChapterStyles(
  zip: JSZip,
  chapterPath: string,
  chapterId: string,
  document: Document,
  seen: Set<string>,
  sheets: Map<string, Promise<string>>,
): Promise<string> {
  const scopeSelector = `.chapter-scope[data-chapter-scope="${chapterId}"] .reader-block-html`;
  const styleChunks: string[] = [];

  const styleTags = Array.from(document.querySelectorAll("style"));
  for (const style of styleTags) {
    const source = style.textContent ?? "";
    if (seen.has(`inline:${source}`)) {
      continue;
    }
    seen.add(`inline:${source}`);
    const css = await rewriteCssUrls(source, chapterPath, zip);
    styleChunks.push(scopeEpubCssText(css, scopeSelector));
  }

  const linkTags = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
  for (const link of linkTags) {
    const href = link.getAttribute("href");
    if (!href) {
      continue;
    }
    const resolved = resolvePath(chapterPath, href);
    if (seen.has(`link:${resolved}`)) {
      continue;
    }
    const entry = zip.file(resolved);
    if (!entry) {
      continue;
    }
    seen.add(`link:${resolved}`);
    let css = sheets.get(resolved);
    if (!css) {
      css = entry.async("text").then(source => rewriteCssUrls(source, resolved, zip));
      sheets.set(resolved, css);
    }
    styleChunks.push(scopeEpubCssText(await css, scopeSelector));
  }

  return styleChunks.join("\n");
}

async function sanitizeChapterDocument(document: Document, zip: JSZip, chapterPath: string): Promise<void> {
  for (const element of Array.from(document.querySelectorAll("*"))) {
    const tagName = element.tagName.toUpperCase();
    if (DISCARD_TAGS.has(tagName)) {
      element.remove();
      continue;
    }

    if (element.hasAttributes()) await sanitizeAttributes(element, zip, chapterPath);
  }
}

async function sanitizeAttributes(element: Element, zip: JSZip, chapterPath: string): Promise<void> {
  for (const attr of Array.from(element.attributes)) {
    const name = attr.name;
    const value = attr.value;
    if (/^on/i.test(name)) {
      element.removeAttribute(name);
      continue;
    }

    if ((name === "href" || name === "xlink:href") && value.toLowerCase().startsWith("javascript:")) {
      element.removeAttribute(name);
      continue;
    }

    if (name === "srcset") {
      element.setAttribute(name, await rewriteSrcSet(value, chapterPath, zip));
      continue;
    }

    if (name === "style") {
      element.setAttribute(name, await rewriteInlineStyle(value, chapterPath, zip));
      continue;
    }

    if (name === "src" || name === "xlink:href" || (name === "href" && ["IMAGE", "USE"].includes(element.tagName.toUpperCase()))) {
      const resolved = await resolveAssetUrl(value, chapterPath, zip);
      if (resolved) {
        element.setAttribute(name, resolved);
      }
    }
  }
}

async function rewriteSrcSet(value: string, chapterPath: string, zip: JSZip): Promise<string> {
  const entries = await Promise.all(
    value.split(",").map(async (entry) => {
      const [url, descriptor] = entry.trim().split(/\s+/, 2);
      const resolved = (await resolveAssetUrl(url, chapterPath, zip)) ?? url;
      return descriptor ? `${resolved} ${descriptor}` : resolved;
    }),
  );
  return entries.join(", ");
}

async function rewriteInlineStyle(value: string, chapterPath: string, zip: JSZip): Promise<string> {
  let result = value;
  const matches = Array.from(value.matchAll(/url\((.*?)\)/g));
  for (const match of matches) {
    const rawUrl = match[1];
    const cleaned = rawUrl.trim().replace(/^['"]|['"]$/g, "");
    const resolved = await resolveAssetUrl(cleaned, chapterPath, zip);
    if (resolved) {
      result = result.replace(match[0], `url("${resolved}")`);
    }
  }
  return result;
}

async function rewriteCssUrls(cssText: string, cssPath: string, zip: JSZip): Promise<string> {
  const matches = Array.from(cssText.matchAll(/url\((.*?)\)/g));
  let nextText = cssText;

  for (const match of matches) {
    const rawUrl = match[1].trim().replace(/^['"]|['"]$/g, "");
    const resolved = resolveAssetUrl(rawUrl, cssPath, zip);
    if (resolved) {
      nextText = nextText.replace(match[0], `url("${resolved}")`);
    }
  }

  return nextText;
}

function normalizeChapter(
  body: Element | null,
  chapterPath: string,
): NormalizedBlock[] {
  if (!body) {
    return [];
  }

  const blocks: NormalizedBlock[] = [];
  let pendingAnchorIds: string[] = [];
  let lastWasSpacer = true;

  const pushBlock = (block: NormalizedBlock, isSpacer = false): void => {
    // Blank lines are kept so both panes stay visually aligned, but a run of
    // them (or one at the very top) adds nothing.
    if (isSpacer && lastWasSpacer) {
      return;
    }

    blocks.push(
      pendingAnchorIds.length
        ? { ...block, sourceHtml: injectAnchorMarkers(block.sourceHtml, pendingAnchorIds) }
        : block,
    );
    pendingAnchorIds = [];
    lastWasSpacer = isSpacer;
  };

  const captureLeaf = (element: Element): void => {
    for (const part of splitOnBlankLines(element)) {
      const block = elementToBlock(part, chapterPath, blocks.length);
      if (block) {
        pushBlock(block, isSpacerElement(part));
      } else {
        pendingAnchorIds.push(...collectAnchorIds(part));
      }
    }
  };

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = normalizeTextContent(node.textContent ?? "");
      if (text) {
        const order = blocks.length;
        const blockId = `${chapterPath}::${order}`;
        pushBlock({
          blockId,
          kind: "p",
          tagName: "p",
          sourceHtml: `<p>${escapeHtml(text)}</p>`,
          sourceText: text,
          translatable: true,
          order,
          sentenceIds: createSentenceIds(blockId, text),
        });
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const element = node as Element;
    const tagName = element.tagName.toUpperCase();

    if (CONTAINER_TAGS.has(tagName) && !shouldCaptureContainer(element)) {
      // The container itself never becomes a block, so keep any link target it
      // carries alive by attaching it to the next block we emit.
      pendingAnchorIds.push(...collectOwnAnchorId(element));
      for (const child of Array.from(element.childNodes)) {
        visit(child);
      }
      return;
    }

    captureLeaf(element);
  };

  for (const child of Array.from(body.childNodes)) {
    visit(child);
  }

  // Empty is a fact about this document, not about the chapter: a chapter is
  // several documents now, and standing in for one of them would put "no
  // readable text" between two paragraphs. The caller answers for the whole.
  return blocks;
}

/**
 * A container is a leaf paragraph only when it holds no further structure.
 * Converter output (Calibre in particular) marks every paragraph with a plain
 * `<div>`, so treating any div without `<p>` children as a single block would
 * swallow a whole chapter into one untranslatable lump.
 */
function shouldCaptureContainer(element: Element): boolean {
  const tagName = element.tagName.toUpperCase();
  if (!["DIV", "SECTION", "ARTICLE", "ASIDE"].includes(tagName)) {
    return false;
  }

  const hasStructuralChildren = Array.from(element.children).some((child) =>
    STRUCTURAL_TAGS.has(child.tagName.toUpperCase()),
  );
  if (hasStructuralChildren) {
    return false;
  }

  const hasText = (element.textContent ?? "").trim().length > 0;
  const hasMedia = !!element.querySelector("img, svg, figure, image");
  const hasLineBreak = !!element.querySelector("br");
  return hasText || hasMedia || hasLineBreak;
}

/**
 * Splits an element on blank lines (runs of two or more `<br>`), which some
 * EPUBs use instead of paragraph markup. Each part keeps the original tag and
 * attributes so chapter CSS still applies.
 */
function splitOnBlankLines(element: Element): Element[] {
  if (element.childElementCount < 2 || NON_SPLITTABLE_TAGS.has(element.tagName.toUpperCase())) {
    return [element];
  }

  const children = Array.from(element.childNodes);
  const groups: Node[][] = [];
  let current: Node[] = [];
  let index = 0;

  while (index < children.length) {
    const node = children[index];
    if (!isLineBreak(node)) {
      current.push(node);
      index += 1;
      continue;
    }

    const run: Node[] = [];
    let breakCount = 0;
    while (index < children.length) {
      const candidate = children[index];
      if (isLineBreak(candidate)) {
        breakCount += 1;
      } else if (!isBlankTextNode(candidate)) {
        break;
      }
      run.push(candidate);
      index += 1;
    }

    if (breakCount >= 2 && current.some(hasRenderableContent)) {
      groups.push(current);
      current = [];
      continue;
    }

    current.push(...run);
  }

  if (current.length) {
    groups.push(current);
  }

  const parts = groups.filter((group) => group.some(hasRenderableContent));
  if (parts.length < 2) {
    return [element];
  }

  return parts.map((group, groupIndex) => {
    const wrapper = element.cloneNode(false) as Element;
    if (groupIndex > 0) {
      wrapper.removeAttribute("id");
    }
    for (const node of group) {
      wrapper.appendChild(node.cloneNode(true));
    }
    return wrapper;
  });
}

function isLineBreak(node: Node): boolean {
  return node.nodeType === Node.ELEMENT_NODE && (node as Element).tagName.toUpperCase() === "BR";
}

function isBlankTextNode(node: Node): boolean {
  return node.nodeType === Node.TEXT_NODE && !(node.textContent ?? "").trim();
}

function hasRenderableContent(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return !!(node.textContent ?? "").trim();
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return false;
  }
  const element = node as Element;
  return !!(element.textContent ?? "").trim() || !!element.querySelector("img, svg, image");
}

/** An element that only contributes vertical space: no text, no media, no rule. */
function isSpacerElement(element: Element): boolean {
  const tagName = element.tagName.toUpperCase();
  if (tagName === "IMG" || tagName === "SVG" || tagName === "HR") {
    return false;
  }
  return !(element.textContent ?? "").trim() && !element.querySelector("img, svg, figure, image");
}

function collectOwnAnchorId(element: Element): string[] {
  const id = element.getAttribute("id");
  return id ? [id] : [];
}

function collectAnchorIds(element: Element): string[] {
  const ids: string[] = [];
  for (const candidate of [element, ...Array.from(element.querySelectorAll("[id], [name]"))]) {
    const id = candidate.getAttribute("id") ?? candidate.getAttribute("name");
    if (id) {
      ids.push(id);
    }
  }
  return ids;
}

function injectAnchorMarkers(sourceHtml: string, anchorIds: string[]): string {
  const document = new DOMParser().parseFromString(sourceHtml, "text/html");
  const root = document.body.firstElementChild;
  if (!root) {
    return sourceHtml;
  }

  for (const id of [...anchorIds].reverse()) {
    if (document.getElementById(id)) {
      continue;
    }
    const anchor = document.createElement("a");
    anchor.setAttribute("id", id);
    anchor.setAttribute("data-anchor-marker", "true");
    root.insertBefore(anchor, root.firstChild);
  }

  return root.outerHTML;
}

function elementToBlock(
  element: Element,
  chapterPath: string,
  order: number,
): NormalizedBlock | undefined {
  const blockId = `${chapterPath}::${order}`;
  const sourceHtml = element.outerHTML;
  const text = collectTextWithBreaks(element);
  const sourceText = text.replace(/\s+/g, " ").replace(/(?:\s*\u0000\s*)+/g, "\n").trim();
  const indented = /^\s/.test(text.replaceAll(LINE_BREAK_MARKER, ""));
  const tagName = element.tagName.toLowerCase();
  const kind = isBlockKind(tagName) ? tagName : "generic";
  const translatable = kind !== "img" && kind !== "hr" && !!sourceText;
  const sentenceIds = translatable
    ? createSentenceIds(blockId, sourceText)
    : undefined;

  if (!translatable && kind !== "hr" && tagName !== "img" && tagName !== "svg" && tagName !== "br" &&
      !element.querySelector("img, svg, figure, image, br")) return undefined;

  const block = { blockId, kind, tagName, sourceHtml, sourceText, translatable, order };
  if (kind === "img") {
    const src = element.getAttribute("src") ?? "";
    const alt = element.getAttribute("alt") ?? sourceText;
    return { ...block, sourceText: alt, meta: { src, alt } };
  }
  return { ...block, indented, sentenceIds };
}

function normalizeTextContent(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function collectTextWithBreaks(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? "";
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return "";
  }

  const element = node as Element;
  const tagName = element.tagName.toUpperCase();
  if (tagName === "BR") {
    return LINE_BREAK_MARKER;
  }
  // Furigana is printed above the line, not in it. Walking into <rt> spliced
  // every reading into the middle of the word it annotates — 温水 arrived as
  // 温ぬく水みず and 八奈見 as 八や奈な見み — in 22% of this book's blocks, and
  // most often on names, which are exactly what the glossary is trying to hold
  // steady. <rp> is the parenthesis shown only where ruby is unsupported.
  if (tagName === "RT" || tagName === "RP") {
    return "";
  }

  const onlyChild = element.firstChild;
  const inner = onlyChild?.nodeType === Node.TEXT_NODE && !onlyChild.nextSibling
    ? onlyChild.textContent ?? ""
    : Array.from(element.childNodes).map(collectTextWithBreaks).join("");
  // A block-level element begins and ends a line as surely as a <br> does. Only
  // <br> counted before, so a letter typeset as divs — a date, a salutation, a
  // body, a signature — came through as one run of text joined by spaces, and
  // the translation had no seams to be laid back into. Markers are collapsed
  // upstream, so nesting one block inside another does not multiply them.
  return STRUCTURAL_TAGS.has(tagName) ? `${LINE_BREAK_MARKER}${inner}${LINE_BREAK_MARKER}` : inner;
}

async function resolveAssetUrl(rawUrl: string, basePath: string, zip: JSZip): Promise<string | undefined> {
  if (!rawUrl || rawUrl.startsWith("#") || /^data:/i.test(rawUrl) || /^[a-z]+:/i.test(rawUrl)) {
    return rawUrl;
  }

  const [pathPart, fragment] = rawUrl.split("#", 2);
  const resolved = resolvePath(basePath, pathPart);
  const mediaType = guessMimeFromPath(resolved);
  const dataUrl = await zipAssetToDataUrl(zip, resolved, mediaType);
  return fragment && dataUrl ? `${dataUrl}#${fragment}` : dataUrl;
}

async function zipAssetToDataUrl(
  zip: JSZip,
  assetPath: string,
  mediaType: string,
): Promise<string | undefined> {
  const asset = zip.file(assetPath);
  if (!asset) {
    return undefined;
  }
  const base64 = await asset.async("base64");
  return `data:${mediaType};base64,${base64}`;
}

function guessMimeFromPath(path: string): string {
  const suffix = /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
  return MIME_TYPES.get(suffix ?? "") ?? "application/octet-stream";
}

const MIME_TYPES = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"],
  ["webp", "image/webp"], ["svg", "image/svg+xml"], ["woff2", "font/woff2"], ["woff", "font/woff"],
  ["ttf", "font/ttf"], ["otf", "font/otf"],
]);

function chapterIdFromHref(bookId: string, href: string, order: number): string {
  const safe = href
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-48);
  return `${order + 1}-${bookId.slice(0, 8)}-${safe || "chapter"}`;
}

function findAllByLocalName(root: Document | Element | undefined, localName: string): Element[] {
  return Array.from(root?.getElementsByTagNameNS("*", localName) ?? []);
}

function findFirstByLocalName(root: Document | Element, localName: string): Element | undefined {
  return root.getElementsByTagNameNS("*", localName)[0];
}

function findFirstChildByLocalName(root: ParentNode | null | undefined, localName: string): Element | undefined {
  if (!root) {
    return undefined;
  }
  return Array.from(root.childNodes).find(
    (node): node is Element =>
      node.nodeType === Node.ELEMENT_NODE && (node as Element).localName === localName,
  );
}
