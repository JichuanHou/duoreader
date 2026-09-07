import JSZip from "jszip";
import type { BookRecord, ChapterRecord, NormalizedBlock, TocItem } from "../app/types";
import { chapterStorageId, createSentenceTokens, escapeHtml, resolvePath, sha256Hex } from "./utils";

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
  manifest: Map<string, ManifestItem>;
  spine: ManifestItem[];
  tocItems: TocItem[];
  opfPath: string;
}

const TEXTUAL_MEDIA_TYPES = new Set(["application/xhtml+xml", "text/html"]);
const CONTAINER_PATH = "META-INF/container.xml";
const BLOCK_TAGS = new Set([
  "P",
  "BLOCKQUOTE",
  "PRE",
  "IMG",
  "HR",
  "TABLE",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "FIGURE",
  "SVG",
]);
const CONTAINER_TAGS = new Set([
  "BODY",
  "SECTION",
  "ARTICLE",
  "DIV",
  "MAIN",
  "NAV",
  "UL",
  "OL",
  "ASIDE",
  "HEADER",
  "FOOTER",
]);
const DISCARD_TAGS = new Set([
  "SCRIPT",
  "NOSCRIPT",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "FORM",
  "INPUT",
  "BUTTON",
  "TEXTAREA",
  "SELECT",
  "META",
  "BASE",
  "LINK",
  "STYLE",
]);
const STRUCTURAL_TAGS = new Set([...BLOCK_TAGS, ...CONTAINER_TAGS]);
const NON_SPLITTABLE_TAGS = new Set(["PRE", "TABLE"]);
const LINE_BREAK_MARKER = "\u0000";

/**
 * Bumped whenever block normalization changes shape. Chapters stored by an older
 * parser are re-ingested from the archived EPUB blob on the next reader open.
 * Block ids are derived from position, so re-ingesting keeps every cached
 * translation; only the blocks and their sentence ids are rebuilt.
 */
export const PARSER_VERSION = 8;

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
  const spine = findAllByLocalName(opfDoc, "itemref").filter(
    (item) => item.parentElement?.localName === "spine",
  );
  const spineItems: ManifestItem[] = [];
  spine.forEach((item) => {
    const idref = item.getAttribute("idref");
    if (!idref) {
      return;
    }
    const manifestItem = manifest.get(idref);
    if (manifestItem && TEXTUAL_MEDIA_TYPES.has(manifestItem.mediaType)) {
      spineItems.push(manifestItem);
    }
  });

  const tocItems = await parseToc(zip, manifest, opfPath, spineItems, bookId);
  return {
    title,
    author,
    language,
    coverDataUrl,
    manifest,
    spine: spineItems,
    tocItems,
    opfPath,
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

  if (!coverId) {
    return undefined;
  }

  const manifestItem = manifest.get(coverId);
  if (!manifestItem) {
    return undefined;
  }

  return zipAssetToDataUrl(zip, manifestItem.href, manifestItem.mediaType);
}

async function parseToc(
  zip: JSZip,
  manifest: Map<string, ManifestItem>,
  opfPath: string,
  spineItems: ManifestItem[],
  bookId: string,
): Promise<TocItem[]> {
  const navItem =
    Array.from(manifest.values()).find((item) => item.properties.includes("nav")) ??
    Array.from(manifest.values()).find((item) => item.mediaType.includes("ncx"));

  const fallbackMap = new Map<string, TocItem>();
  spineItems.forEach((item, index) => {
    const chapterId = chapterIdFromHref(bookId, item.href, index);
    fallbackMap.set(stripFragment(item.href), {
      id: `${chapterId}-toc`,
      label: `Chapter ${index + 1}`,
      chapterId,
      order: index,
    });
  });

  if (!navItem) {
    return Array.from(fallbackMap.values());
  }

  // Manifest hrefs were resolved against the OPF when the manifest was built,
  // so navItem.href is already the path inside the archive. Resolving it a
  // second time asked for OEBPS/OEBPS/nav.xhtml, which no zip holds, and the
  // guard below then handed back the fallback — a book whose contents were
  // sitting there, unopened, listed as Chapter 1..59. It went unnoticed
  // because resolving twice is harmless when the OPF sits at the archive
  // root: only books that keep it in a subdirectory lost their contents.
  const entry = zip.file(navItem.href);
  if (!entry) {
    return Array.from(fallbackMap.values());
  }

  if (navItem.mediaType.includes("ncx")) {
    return parseNcx(await entry.async("text"), navItem.href, fallbackMap);
  }

  return parseNavDocument(await entry.async("text"), navItem.href, fallbackMap);
}

function parseNcx(xml: string, ncxPath: string, fallbackMap: Map<string, TocItem>): TocItem[] {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const result: TocItem[] = [];
  findAllByLocalName(document, "navPoint").forEach((point, index) => {
    const src = findFirstChildByLocalName(point, "content")?.getAttribute("src");
    if (!src) {
      return;
    }
    // An NCX src is written relative to the NCX, while the keys here are full
    // archive paths, so the two only met when the NCX sat at the root.
    const href = stripFragment(resolvePath(ncxPath, src));
    const fallback = fallbackMap.get(href);
    if (!fallback) {
      return;
    }
    result.push({
      ...fallback,
      label: findFirstByLocalName(point, "text")?.textContent?.trim() || fallback.label,
      order: index,
    });
  });
  return result.length ? result : Array.from(fallbackMap.values());
}

function parseNavDocument(
  html: string,
  navPath: string,
  fallbackMap: Map<string, TocItem>,
): TocItem[] {
  const document = new DOMParser().parseFromString(html, "application/xhtml+xml");
  const nav =
    document.querySelector('nav[epub\\:type="toc"]') ??
    document.querySelector('nav[role="doc-toc"]') ??
    document.querySelector("nav");
  const anchors = nav?.querySelectorAll("a") ?? [];
  const result: TocItem[] = [];
  anchors.forEach((anchor, index) => {
    const href = anchor.getAttribute("href");
    if (!href) {
      return;
    }
    const resolved = stripFragment(resolvePath(navPath, href));
    const fallback = fallbackMap.get(resolved);
    if (!fallback) {
      return;
    }
    result.push({
      ...fallback,
      label: anchor.textContent?.trim() || fallback.label,
      order: index,
    });
  });
  return result.length ? result : Array.from(fallbackMap.values());
}

async function parseChapters(
  zip: JSZip,
  bookId: string,
  parsedPackage: ParsedPackage,
): Promise<ChapterRecord[]> {
  const tocByHref = new Map(parsedPackage.tocItems.map((item) => [item.chapterId, item]));
  const chapters: ChapterRecord[] = [];

  for (const [order, item] of parsedPackage.spine.entries()) {
    const chapterId = chapterIdFromHref(bookId, item.href, order);
    const entry = zip.file(item.href);
    if (!entry) {
      continue;
    }

    const html = await entry.async("text");
    const document = new DOMParser().parseFromString(html, "application/xhtml+xml");
    const styleText = await collectChapterStyles(zip, item.href, chapterId, document);
    await sanitizeChapterDocument(document, zip, item.href);
    const bodyClassName = document.body?.getAttribute("class") ?? undefined;
    const bodyStyle = document.body?.getAttribute("style") ?? undefined;
    const bodyDir = document.body?.getAttribute("dir") ?? undefined;
    const bodyLang =
      document.body?.getAttribute("lang") ?? document.body?.getAttribute("xml:lang") ?? undefined;
    const blocks = await normalizeChapter(document.body, item.href, order);
    const firstHeading = blocks.find((block) => /^h[1-6]$/.test(block.tagName))?.sourceText;
    const chapterTitle = parsedPackage.tocItems.find((tocItem) => tocItem.chapterId === chapterId)?.label;

    chapters.push({
      id: chapterStorageId(bookId, chapterId),
      bookId,
      chapterId,
      href: item.href,
      title: chapterTitle || firstHeading || `Chapter ${order + 1}`,
      order,
      styleText,
      bodyClassName,
      bodyStyle,
      bodyDir,
      bodyLang: resolveChapterLanguage(bodyLang, blocks),
      blocks: blocks.length ? blocks : createEmptyChapter(order),
      parserVersion: PARSER_VERSION,
    });
  }

  if (!parsedPackage.tocItems.length) {
    return chapters;
  }

  return chapters.map((chapter) => {
    const tocItem = tocByHref.get(chapter.chapterId);
    return tocItem ? { ...chapter, title: tocItem.label } : chapter;
  });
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

async function collectChapterStyles(
  zip: JSZip,
  chapterPath: string,
  chapterId: string,
  document: Document,
): Promise<string> {
  const scopeSelector = `.chapter-scope[data-chapter-scope="${chapterId}"]`;
  const styleChunks: string[] = [];

  const styleTags = Array.from(document.querySelectorAll("style"));
  for (const style of styleTags) {
    const css = await rewriteCssUrls(style.textContent ?? "", chapterPath, zip);
    styleChunks.push(scopeCssText(css, scopeSelector));
  }

  const linkTags = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
  for (const link of linkTags) {
    const href = link.getAttribute("href");
    if (!href) {
      continue;
    }
    const resolved = resolvePath(chapterPath, href);
    const entry = zip.file(resolved);
    if (!entry) {
      continue;
    }
    const css = await rewriteCssUrls(await entry.async("text"), resolved, zip);
    styleChunks.push(scopeCssText(css, scopeSelector));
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

    await sanitizeAttributes(element, zip, chapterPath);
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

    if (name === "src") {
      const resolved = await resolveAssetUrl(value, chapterPath, zip);
      if (resolved) {
        element.setAttribute(name, resolved);
      }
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

    if ((name === "href" || name === "xlink:href") && shouldRewriteHref(element, name)) {
      const resolved = await resolveAssetUrl(value, chapterPath, zip);
      if (resolved) {
        element.setAttribute(name, resolved);
      }
    }
  }
}

function shouldRewriteHref(element: Element, attributeName: string): boolean {
  const tagName = element.tagName.toUpperCase();
  return attributeName === "xlink:href" || tagName === "IMAGE" || tagName === "USE";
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

function scopeCssText(cssText: string, scopeSelector: string): string {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    return serializeCssRules(sheet.cssRules, scopeSelector);
  } catch {
    return cssText
      .split("}")
      .map((chunk) => {
        const trimmed = chunk.trim();
        if (!trimmed) {
          return "";
        }
        const [selectorPart, bodyPart] = trimmed.split("{");
        if (!bodyPart || selectorPart.trim().startsWith("@")) {
          return `${trimmed}}`;
        }
        const selectors = selectorPart
          .split(",")
          .map((selector) => `${scopeSelector} ${selector.trim().replace(/^(html|body|:root)\b/g, "").trim() || "*"}`)
          .join(", ");
        return `${selectors} {${bodyPart}}`;
      })
      .join("\n");
  }
}

function serializeCssRules(rules: CSSRuleList, scopeSelector: string): string {
  return Array.from(rules)
    .map((rule) => {
      if (rule.type === CSSRule.STYLE_RULE) {
        const styleRule = rule as CSSStyleRule;
        const selectors = styleRule.selectorText
          .split(",")
          .map((selector) => `${scopeSelector} ${normalizeScopedSelector(selector)}`)
          .join(", ");
        return `${selectors} { ${styleRule.style.cssText} }`;
      }

      if (rule.type === CSSRule.MEDIA_RULE) {
        const mediaRule = rule as CSSMediaRule;
        return `@media ${mediaRule.conditionText} { ${serializeCssRules(mediaRule.cssRules, scopeSelector)} }`;
      }

      if (rule.type === CSSRule.SUPPORTS_RULE) {
        const supportsRule = rule as CSSSupportsRule;
        return `@supports ${supportsRule.conditionText} { ${serializeCssRules(supportsRule.cssRules, scopeSelector)} }`;
      }

      return rule.cssText;
    })
    .join("\n");
}

function normalizeScopedSelector(selector: string): string {
  const trimmed = selector.trim();
  if (!trimmed || trimmed === "html" || trimmed === "body" || trimmed === ":root") {
    return "*";
  }
  return trimmed
    .replace(/\bhtml\b/g, "")
    .replace(/\bbody\b/g, "")
    .replace(/:root/g, "")
    .trim() || "*";
}

async function normalizeChapter(
  body: Element | null,
  chapterPath: string,
  chapterOrder: number,
): Promise<NormalizedBlock[]> {
  if (!body) {
    return [];
  }

  const blocks: NormalizedBlock[] = [];
  let order = 0;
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
    order += 1;
  };

  const captureLeaf = (element: Element): void => {
    for (const part of splitOnBlankLines(element)) {
      const block = elementToBlock(part, chapterPath, order);
      if (block) {
        pushBlock(block, isSpacerElement(part));
      } else {
        pendingAnchorIds.push(...collectAnchorIds(part));
      }
    }
  };

  const visit = async (node: Node): Promise<void> => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = normalizeTextContent(node.textContent ?? "");
      if (text) {
        const blockId = `${chapterPath}::${order}`;
        const sentences = createSentenceTokens(blockId, text);
        pushBlock({
          blockId,
          kind: "p",
          tagName: "p",
          sourceHtml: `<p>${escapeHtml(text)}</p>`,
          sourceText: text,
          translatable: true,
          order,
          sentenceIds: sentences.map((sentence) => sentence.id),
        });
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const element = node as Element;
    const tagName = element.tagName.toUpperCase();

    if (BLOCK_TAGS.has(tagName) || shouldCaptureContainer(element)) {
      captureLeaf(element);
      return;
    }

    if (CONTAINER_TAGS.has(tagName)) {
      // The container itself never becomes a block, so keep any link target it
      // carries alive by attaching it to the next block we emit.
      pendingAnchorIds.push(...collectOwnAnchorId(element));
      for (const child of Array.from(element.childNodes)) {
        await visit(child);
      }
      return;
    }

    captureLeaf(element);
  };

  for (const child of Array.from(body.childNodes)) {
    await visit(child);
  }

  return blocks.length ? blocks : createEmptyChapter(chapterOrder);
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
  if (NON_SPLITTABLE_TAGS.has(element.tagName.toUpperCase())) {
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
  const sourceText = extractBlockText(element);
  const indented = hasOpeningIndent(element);
  const tagName = element.tagName.toLowerCase();
  const kind = resolveBlockKind(tagName);
  const hasMedia = !!element.querySelector("img, svg, figure, image") || tagName === "img" || tagName === "svg";
  const hasLineBreak = tagName === "br" || !!element.querySelector("br");
  const translatable = kind !== "img" && kind !== "hr" && !!sourceText;
  const sentenceIds = translatable
    ? createSentenceTokens(blockId, sourceText).map((sentence) => sentence.id)
    : undefined;

  if (!translatable && !hasMedia && !hasLineBreak && kind !== "hr") {
    return undefined;
  }

  if (kind === "img") {
    const image = tagName === "img" ? element : element.querySelector("img");
    const src = image?.getAttribute("src") ?? "";
    const alt = image?.getAttribute("alt") ?? sourceText;
    return {
      blockId,
      kind,
      tagName,
      sourceHtml,
      sourceText: alt,
      translatable: false,
      order,
      meta: {
        src,
        alt,
      },
    };
  }

  return {
    blockId,
    kind,
    tagName,
    sourceHtml,
    sourceText,
    translatable,
    indented,
    order,
    sentenceIds,
  };
}

function resolveBlockKind(tagName: string): NormalizedBlock["kind"] {
  if (tagName === "figure") {
    return "figure";
  }
  if (tagName === "div" || tagName === "section" || tagName === "article" || tagName === "aside" || tagName === "svg") {
    return "generic";
  }
  if (
    tagName === "h1" ||
    tagName === "h2" ||
    tagName === "h3" ||
    tagName === "h4" ||
    tagName === "h5" ||
    tagName === "h6" ||
    tagName === "p" ||
    tagName === "li" ||
    tagName === "blockquote" ||
    tagName === "pre" ||
    tagName === "img" ||
    tagName === "hr" ||
    tagName === "table"
  ) {
    return tagName;
  }
  return "generic";
}

function normalizeTextContent(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Reads a block's text with `<br>` turned into real newlines, so verse,
 * dedications, and address blocks keep their line structure through
 * translation. Whitespace from source formatting still collapses.
 */
function extractBlockText(element: Element): string {
  return collectTextWithBreaks(element)
    .replace(/\s+/g, " ")
    .replace(/(?:\s*\u0000\s*)+/g, "\n")
    .trim();
}

/**
 * Whether the source printed this paragraph with an opening indent.
 *
 * Recorded as a fact about the paragraph rather than carried as a character.
 * The indent here is a real 　 in the text, not a CSS rule, and extractBlockText
 * trims it, so the model never sees it and the translation never has one. What
 * it does reach is the rendering: the translation is laid into a copy of this
 * markup, and a whitespace-only text node is skipped there and left in place —
 * so the indent survived exactly where the book happened to split it into its
 * own node, which is where a page anchor sits between the space and the first
 * word, and nowhere else. One paragraph in six, by accident of the file.
 *
 * A flag instead of the character also lets each language indent the way it
 * indents. Japanese opens with one full-width space and Chinese with two; the
 * translation column can be given the width its own convention asks for rather
 * than the width the source used.
 */
function hasOpeningIndent(element: Element): boolean {
  return /^\s/.test(collectTextWithBreaks(element).replaceAll(LINE_BREAK_MARKER, ""));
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

  const inner = Array.from(element.childNodes).map(collectTextWithBreaks).join("");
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
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) {
    return "image/png";
  }
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (lower.endsWith(".gif")) {
    return "image/gif";
  }
  if (lower.endsWith(".webp")) {
    return "image/webp";
  }
  if (lower.endsWith(".svg")) {
    return "image/svg+xml";
  }
  if (lower.endsWith(".woff2")) {
    return "font/woff2";
  }
  if (lower.endsWith(".woff")) {
    return "font/woff";
  }
  if (lower.endsWith(".ttf")) {
    return "font/ttf";
  }
  if (lower.endsWith(".otf")) {
    return "font/otf";
  }
  return "application/octet-stream";
}

function stripFragment(href: string): string {
  return href.split("#")[0];
}

function chapterIdFromHref(bookId: string, href: string, order: number): string {
  const safe = href
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-48);
  return `${order + 1}-${bookId.slice(0, 8)}-${safe || "chapter"}`;
}

function findAllByLocalName(root: ParentNode | null | undefined, localName: string): Element[] {
  if (!root) {
    return [];
  }
  return Array.from(root.querySelectorAll("*")).filter((element) => element.localName === localName);
}

function findFirstByLocalName(root: ParentNode | null | undefined, localName: string): Element | undefined {
  return findAllByLocalName(root, localName)[0];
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
