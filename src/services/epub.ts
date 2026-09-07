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
 * Block ids are derived from position, so a bump that leaves the chapters
 * themselves alone keeps every cached translation; only the blocks and their
 * sentence ids are rebuilt.
 *
 * A bump that changes which documents make up a chapter does not: translations
 * are stored under the chapter they were made for, and a chapter that no longer
 * exists takes them with it. Version 10 is such a bump, which is why re-ingest
 * sweeps what it supersedes rather than writing over it.
 */
export const PARSER_VERSION = 10;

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

  // Every spine document, addressable by the href a TOC entry would name it
  // by. Only a document the book's own TOC points at becomes a chapter, so
  // this is a lookup and never an answer: a book with no TOC has no contents,
  // and inventing "Chapter 1..59" for it would fill the list with the names of
  // files rather than the names of anything the book has.
  const spineMap = new Map<string, TocItem>();
  spineItems.forEach((item, index) => {
    const chapterId = chapterIdFromHref(bookId, item.href, index);
    spineMap.set(stripFragment(item.href), {
      id: `${chapterId}-toc`,
      label: "",
      chapterId,
      order: index,
    });
  });

  if (!navItem) {
    return [];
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
    return [];
  }

  if (navItem.mediaType.includes("ncx")) {
    return parseNcx(await entry.async("text"), navItem.href, spineMap);
  }

  return parseNavDocument(await entry.async("text"), navItem.href, spineMap);
}

function parseNcx(xml: string, ncxPath: string, spineMap: Map<string, TocItem>): TocItem[] {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const claimed = new Set<string>();
  const result: TocItem[] = [];
  findAllByLocalName(document, "navPoint").forEach((point) => {
    const src = findFirstChildByLocalName(point, "content")?.getAttribute("src");
    if (!src) {
      return;
    }
    // An NCX src is written relative to the NCX, while the keys here are full
    // archive paths, so the two only met when the NCX sat at the root.
    const href = stripFragment(resolvePath(ncxPath, src));
    const spineItem = spineMap.get(href);
    const label = findFirstByLocalName(point, "text")?.textContent?.trim();
    // A second entry into a document already claimed is a heading within a
    // chapter, not a chapter of its own: the two would name the same file and
    // the later one would take the earlier one's text away from it.
    if (!spineItem || !label || claimed.has(href)) {
      return;
    }
    claimed.add(href);
    result.push({ ...spineItem, label, order: result.length });
  });
  return result;
}

function parseNavDocument(
  html: string,
  navPath: string,
  spineMap: Map<string, TocItem>,
): TocItem[] {
  const document = new DOMParser().parseFromString(html, "application/xhtml+xml");
  // The toc nav in preference to any other, because a book carrying a
  // page-list offers a few hundred anchors labelled with page numbers and
  // those are not its contents. Any nav at all only as a last resort.
  const nav =
    document.querySelector('nav[epub\\:type="toc"]') ??
    document.querySelector('nav[role="doc-toc"]') ??
    document.querySelector("nav");
  const anchors = nav?.querySelectorAll("a") ?? [];
  const claimed = new Set<string>();
  const result: TocItem[] = [];
  anchors.forEach((anchor) => {
    const href = anchor.getAttribute("href");
    if (!href) {
      return;
    }
    const resolved = stripFragment(resolvePath(navPath, href));
    const spineItem = spineMap.get(resolved);
    const label = anchor.textContent?.trim();
    // See parseNcx: a repeat entry into one document is a heading inside it.
    if (!spineItem || !label || claimed.has(resolved)) {
      return;
    }
    claimed.add(resolved);
    result.push({ ...spineItem, label, order: result.length });
  });
  return result;
}

/** The documents one chapter is made of, and the name the book gives it. */
interface SpineGroup {
  lead: ManifestItem;
  leadIndex: number;
  title: string;
  items: ManifestItem[];
}

/**
 * The spine, cut into chapters where the book's own TOC says a chapter begins.
 *
 * A full-page plate cannot sit inside a spine document, so a chapter printed
 * with one is filed as text, plate, text — three documents where the book has
 * one chapter, and the TOC names only the first. Read one document per chapter
 * that became "Chapter 12", an illustration, listed among the contents as
 * though it were a story; this book filed 59 documents for 22 chapters, and 37
 * of the rows in its contents were names no part of the book uses.
 *
 * Cutting only at the TOC also settles what to do with an afterword the TOC
 * omits: it belongs to the chapter it is printed after, because that is all the
 * book says about it. Naming it ourselves would be inventing contents.
 *
 * Only between two names, though. A document sitting between them is bounded by
 * the book's own account of itself — this chapter starts here, the next one
 * there, so what lies between belongs to the first. Past the last name the book
 * has stopped describing itself, and absorbing there is guessing rather than
 * reading: When Nietzsche Wept names its title page and nothing else, and a
 * chapter that ran to the last name would have been the entire novel, filed as
 * one chapter of 34 documents. Held to what the names bound, it keeps 34.
 *
 * A book with no TOC keeps a chapter per document, so that turning the page
 * still works; those chapters carry no title and the contents list is empty,
 * which is the truth about such a book.
 */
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
  const chapters: ChapterRecord[] = [];

  for (const [order, group] of groupSpine(bookId, parsedPackage).entries()) {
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
      const styleText = await collectChapterStyles(zip, item.href, chapterId, document, seenStyles);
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
      blocks.push(...(await normalizeChapter(document.body, item.href)));
    }

    if (!body) {
      continue;
    }

    chapters.push({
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
    });
  }

  return chapters;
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
): Promise<string> {
  const scopeSelector = `.chapter-scope[data-chapter-scope="${chapterId}"]`;
  const styleChunks: string[] = [];

  const styleTags = Array.from(document.querySelectorAll("style"));
  for (const style of styleTags) {
    const source = style.textContent ?? "";
    if (seen.has(`inline:${source}`)) {
      continue;
    }
    seen.add(`inline:${source}`);
    const css = await rewriteCssUrls(source, chapterPath, zip);
    styleChunks.push(scopeCssText(css, scopeSelector));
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
