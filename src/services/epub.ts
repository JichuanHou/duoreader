import JSZip from "jszip";
import type { BookRecord, ChapterRecord, NormalizedBlock, TocItem } from "../app/types";
import { chapterStorageId, createSentenceIds, escapeHtml, resolvePath, stripFragment, sha256Hex } from "./utils";
import { scopeEpubCssText } from "./epubStyles";

interface ManifestItem { id: string; href: string; mediaType: string; properties: string[] }
interface SpineEntry { item: ManifestItem; spineIndex: number }
interface ParsedPackage {
  title: string; author: string; language?: string; coverDataUrl?: string;
  spine: SpineEntry[]; tocItems: TocItem[];
}
interface SpineGroup { lead: ManifestItem; leadIndex: number; title: string; items: ManifestItem[] }

const TEXTUAL_MEDIA_TYPES = new Set(["application/xhtml+xml", "text/html"]);
const BLOCK_KINDS = new Set(["p", "blockquote", "pre", "img", "hr", "table", "li", "h1", "h2", "h3", "h4", "h5", "h6", "figure"]);
const BLOCK_TAGS = new Set([...Array.from(BLOCK_KINDS, (t) => t.toUpperCase()), "SVG"]);
const CONTAINER_TAGS = new Set(["BODY", "SECTION", "ARTICLE", "DIV", "MAIN", "NAV", "UL", "OL", "ASIDE", "HEADER", "FOOTER"]);
const DISCARD_TAGS = new Set([
  "SCRIPT", "NOSCRIPT", "IFRAME", "OBJECT", "EMBED", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT", "META", "BASE", "LINK", "STYLE",
]);
const STRUCTURAL_TAGS = new Set([...BLOCK_TAGS, ...CONTAINER_TAGS]);
const NON_SPLITTABLE_TAGS = new Set(["PRE", "TABLE"]);
const LINE_BREAK_MARKER = "\u0000";
const KANA = /[぀-ゟ゠-ヿ]/;
const MIME_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf",
};

export const PARSER_VERSION = 13;

const FRONTMATTER_RE = /^(?:cover|title\s*page|half\s*title|copyright|colophon|imprint|dedication|epigraph|contents|table\s+of\s+contents|toc|also\s+by|praise|front\s*matter|about\s+the\s+author|acknowledg(?:e)?ments?|目录|封面|版权|扉页|献词|致谢)$/i;
export const isFrontmatterTitle = (title: string): boolean => FRONTMATTER_RE.test(title.trim());

export function findOpeningChapter(chapters: ChapterRecord[]): ChapterRecord | undefined {
  if (!chapters.length) return undefined;
  const prose = chapters.find((ch) => {
    if (isFrontmatterTitle(ch.title)) return false;
    const textBlocks = ch.blocks.filter((b) => b.translatable && b.sourceText.trim().length > 0);
    const totalChars = textBlocks.reduce((sum, b) => sum + b.sourceText.trim().length, 0);
    return textBlocks.length >= 2 && totalChars >= 120;
  });
  return prose ?? chapters[0];
}

export class EpubIngestService {
  async ingest(file: File): Promise<{ book: BookRecord; chapters: ChapterRecord[] }> {
    if (!file.name.toLowerCase().endsWith(".epub")) throw new Error("Only .epub files are supported.");
    const buffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(buffer);
    const bookId = (await sha256Hex(buffer)).slice(0, 24);
    const pkg = await parsePackage(zip, bookId);
    const groups = groupSpine(bookId, pkg);
    const sheets = new Map<string, Promise<string>>();
    const chapters: ChapterRecord[] = [];
    for (let start = 0; start < groups.length; start += 4) {
      const batch = await Promise.all(
        groups.slice(start, start + 4).map((g, offset) => parseChapter(zip, bookId, g, start + offset, sheets)),
      );
      for (const ch of batch) if (ch) chapters.push(ch);
    }
    const now = new Date().toISOString();
    return {
      book: {
        id: bookId, fileName: file.name, fileSize: file.size, fileBlob: file,
        title: pkg.title || file.name.replace(/\.epub$/i, ""),
        author: pkg.author || "Unknown author",
        language: pkg.language, coverDataUrl: pkg.coverDataUrl, toc: pkg.tocItems,
        createdAt: now, updatedAt: now,
      },
      chapters,
    };
  }
}

const childByLocalName = (root: ParentNode | null | undefined, localName: string): Element | undefined =>
  root ? Array.from(root.childNodes).find((n): n is Element => n.nodeType === Node.ELEMENT_NODE && (n as Element).localName === localName) : undefined;

async function parsePackage(zip: JSZip, bookId: string): Promise<ParsedPackage> {
  const container = zip.file("META-INF/container.xml");
  if (!container) throw new Error("EPUB container.xml is missing.");
  const parser = new DOMParser();
  const opfPath = parser.parseFromString(await container.async("text"), "application/xml")
    .getElementsByTagNameNS("*", "rootfile")[0]?.getAttribute("full-path");
  if (!opfPath) throw new Error("Unable to locate the EPUB package document.");
  const opfEntry = zip.file(opfPath);
  if (!opfEntry) throw new Error("The EPUB package document could not be read.");

  const opfDoc = parser.parseFromString(await opfEntry.async("text"), "application/xml");
  const metadata = opfDoc.getElementsByTagNameNS("*", "metadata")[0];
  const title = childByLocalName(metadata, "title")?.textContent?.trim() ?? "";
  const author = childByLocalName(metadata, "creator")?.textContent?.trim() ?? "";
  const language = childByLocalName(metadata, "language")?.textContent?.trim() ?? undefined;

  const manifest = new Map<string, ManifestItem>();
  for (const item of Array.from(opfDoc.getElementsByTagNameNS("*", "item"))) {
    if (item.parentElement?.localName !== "manifest") continue;
    const [id, href, mediaType] = [item.getAttribute("id"), item.getAttribute("href"), item.getAttribute("media-type")];
    if (id && href && mediaType) {
      manifest.set(id, { id, href: resolvePath(opfPath, href), mediaType, properties: item.getAttribute("properties")?.split(/\s+/).filter(Boolean) ?? [] });
    }
  }

  const coverId =
    Array.from(metadata?.getElementsByTagNameNS("*", "meta") ?? []).find((m) => m.getAttribute("name") === "cover")?.getAttribute("content") ??
    Array.from(manifest.values()).find((i) => i.properties.includes("cover-image"))?.id;
  const cover = coverId ? manifest.get(coverId) : undefined;
  const coverDataUrl = cover && (await zipAssetToDataUrl(zip, cover.href, cover.mediaType));

  const rawSpine: SpineEntry[] = [];
  for (const ref of Array.from(opfDoc.getElementsByTagNameNS("*", "itemref"))) {
    if (ref.parentElement?.localName !== "spine") continue;
    const item = manifest.get(ref.getAttribute("idref") ?? "");
    if (item && TEXTUAL_MEDIA_TYPES.has(item.mediaType)) {
      rawSpine.push({ item, spineIndex: rawSpine.length });
    }
  }
  const nonNav = rawSpine.filter(({ item }) => !item.properties.includes("nav"));
  const spine = nonNav.length ? nonNav : rawSpine;
  return { title, author, language, coverDataUrl, spine, tocItems: await parseToc(zip, manifest, spine, bookId) };
}

async function parseToc(zip: JSZip, manifest: Map<string, ManifestItem>, spineEntries: SpineEntry[], bookId: string): Promise<TocItem[]> {
  const items = Array.from(manifest.values());
  const navItem = items.find((i) => i.properties.includes("nav")) ?? items.find((i) => i.mediaType.includes("ncx"));
  const entry = navItem && zip.file(navItem.href);
  if (!navItem || !entry) return [];

  const spine = new Map(spineEntries.map(({ item, spineIndex }) => [stripFragment(item.href), chapterIdFromHref(bookId, item.href, spineIndex)]));
  const ncx = navItem.mediaType.includes("ncx");
  const doc = new DOMParser().parseFromString(await entry.async("text"), ncx ? "application/xml" : "application/xhtml+xml");

  const rawEntries: { href: string; label: string; depth: number }[] = [];
  if (ncx) {
    const walkNcx = (parent: Element | null | undefined, depth: number) => {
      if (!parent) return;
      for (const node of Array.from(parent.children)) {
        if (node.localName !== "navPoint") continue;
        const href = childByLocalName(node, "content")?.getAttribute("src")?.trim();
        const label = childByLocalName(childByLocalName(node, "navLabel"), "text")?.textContent?.replace(/\s+/g, " ").trim();
        if (href && label) rawEntries.push({ href, label, depth });
        walkNcx(node, depth + 1);
      }
    };
    walkNcx(doc.getElementsByTagNameNS("*", "navMap")[0], 0);
  } else {
    const nav = doc.querySelector('nav[epub\\:type="toc"]') ?? doc.querySelector('nav[role="doc-toc"]') ?? doc.querySelector("nav");
    const walkList = (list: Element | null | undefined, depth: number) => {
      if (!list) return;
      for (const li of Array.from(list.children)) {
        if (li.localName !== "li") continue;
        const link = Array.from(li.children).find((c) => c.localName === "a") ?? li.querySelector(":scope > span > a, :scope > div > a");
        const href = link?.getAttribute("href")?.trim();
        const label = link?.textContent?.replace(/\s+/g, " ").trim();
        if (href && label) rawEntries.push({ href, label, depth });
        for (const sub of Array.from(li.children)) {
          if (sub.localName === "ol" || sub.localName === "ul") walkList(sub, depth + 1);
        }
      }
    };
    const rootList = nav && Array.from(nav.children).find((c) => c.localName === "ol" || c.localName === "ul");
    if (rootList) walkList(rootList, 0);
    else if (nav) {
      for (const a of Array.from(nav.querySelectorAll("a"))) {
        const href = a.getAttribute("href")?.trim();
        const label = a.textContent?.replace(/\s+/g, " ").trim();
        if (href && label) rawEntries.push({ href, label, depth: 0 });
      }
    }
  }

  const claimed = new Set<string>();
  const result: TocItem[] = [];
  for (const raw of rawEntries) {
    const resolved = resolvePath(navItem.href, raw.href);
    const [rawPath, rawFragment = ""] = resolved.split("#", 2);
    const path = stripFragment(rawPath);
    let fragment = rawFragment.trim();
    if (fragment) try { fragment = decodeURIComponent(fragment); } catch {}
    const chapterId = spine.get(path);
    const dedupeKey = `${path}#${fragment}`;
    if (!chapterId || claimed.has(dedupeKey)) continue;
    claimed.add(dedupeKey);
    result.push({
      id: `${chapterId}-toc-${result.length}`,
      chapterId,
      label: raw.label,
      order: result.length,
      ...(fragment ? { fragment } : {}),
      ...(raw.depth > 0 ? { depth: raw.depth } : {}),
    });
  }
  return result;
}

function groupSpine(bookId: string, pkg: ParsedPackage): SpineGroup[] {
  const titleById = new Map<string, string>();
  for (const item of pkg.tocItems) {
    if (!titleById.has(item.chapterId)) titleById.set(item.chapterId, item.label);
  }
  const titleAt = (entry: SpineEntry) => titleById.get(chapterIdFromHref(bookId, entry.item.href, entry.spineIndex));
  const lastNamed = pkg.spine.reduce((last, entry, i) => (titleAt(entry) === undefined ? last : i), -1);

  const groups: SpineGroup[] = [];
  pkg.spine.forEach((entry, index) => {
    const title = titleAt(entry);
    if (title !== undefined || index > lastNamed || !groups.length) {
      groups.push({ lead: entry.item, leadIndex: entry.spineIndex, title: title ?? "", items: [entry.item] });
    } else {
      groups[groups.length - 1].items.push(entry.item);
    }
  });
  return groups;
}

async function parseChapter(
  zip: JSZip, bookId: string, group: SpineGroup, order: number, sheets: Map<string, Promise<string>>,
): Promise<ChapterRecord | undefined> {
  const chapterId = chapterIdFromHref(bookId, group.lead.href, group.leadIndex);
  const seenStyles = new Set<string>();
  const styleChunks: string[] = [];
  const blocks: NormalizedBlock[] = [];
  let body: { className?: string; style?: string; dir?: string; lang?: string } | undefined;
  let fallbackTitle = "";

  for (const item of group.items) {
    const entry = zip.file(item.href);
    if (!entry) continue;
    const doc = new DOMParser().parseFromString(await entry.async("text"), "application/xhtml+xml");
    if (!group.title && !fallbackTitle) {
      const heading = doc.body?.querySelector("h1, h2, h3")?.textContent?.replace(/\s+/g, " ").trim();
      const docTitle = doc.querySelector("title")?.textContent?.replace(/\s+/g, " ").trim();
      const candidate = heading || (docTitle && !/\.(?:x?html?)$/i.test(docTitle) ? docTitle : "");
      if (candidate) fallbackTitle = candidate.slice(0, 120);
    }
    const styleText = await collectChapterStyles(zip, item.href, chapterId, doc, seenStyles, sheets);
    if (styleText) styleChunks.push(styleText);
    await sanitizeChapterDocument(doc, zip, item.href);

    body ??= {
      className: doc.body?.getAttribute("class") ?? undefined,
      style: doc.body?.getAttribute("style") ?? undefined,
      dir: doc.body?.getAttribute("dir") ?? undefined,
      lang: doc.body?.getAttribute("lang") ?? doc.body?.getAttribute("xml:lang") ?? undefined,
    };
    blocks.push(...normalizeChapter(doc.body, item.href));
  }
  if (!body) return undefined;

  const hasText = blocks.some((b) => b.translatable && b.sourceText.trim());
  const title = group.title || fallbackTitle || (order === 0 && !hasText ? "Cover" : `Chapter ${order + 1}`);

  return {
    id: chapterStorageId(bookId, chapterId), bookId, chapterId, href: group.lead.href, title, order,
    styleText: styleChunks.join("\n"),
    bodyClassName: body.className, bodyStyle: body.style, bodyDir: body.dir,
    bodyLang: body.lang?.toLowerCase().startsWith("ja") ? body.lang : blocks.some((b) => KANA.test(b.sourceText)) ? "ja" : body.lang,
    blocks: blocks.length
      ? blocks.map((b, i) => ({ ...b, order: i }))
      : [{
          blockId: `empty-${order}`, kind: "p", tagName: "p",
          sourceHtml: "<p>This chapter does not contain readable text blocks.</p>",
          sourceText: "This chapter does not contain readable text blocks.",
          translatable: true, order: 0, sentenceIds: [`empty-${order}::s0`],
        }],
    parserVersion: PARSER_VERSION,
  };
}

async function collectChapterStyles(
  zip: JSZip, chapterPath: string, chapterId: string, doc: Document, seen: Set<string>, sheets: Map<string, Promise<string>>,
): Promise<string> {
  const scopeSelector = `.chapter-scope[data-chapter-scope="${chapterId}"] .reader-block-html`;
  const chunks: string[] = [];
  for (const style of Array.from(doc.querySelectorAll("style"))) {
    const source = style.textContent ?? "";
    if (seen.has(`inline:${source}`)) continue;
    seen.add(`inline:${source}`);
    chunks.push(scopeEpubCssText(await rewriteCssUrls(source, chapterPath, zip), scopeSelector));
  }
  for (const link of Array.from(doc.querySelectorAll('link[rel="stylesheet"]'))) {
    const href = link.getAttribute("href");
    if (!href) continue;
    const resolved = resolvePath(chapterPath, href);
    const entry = !seen.has(`link:${resolved}`) ? zip.file(resolved) : null;
    if (!entry) continue;
    seen.add(`link:${resolved}`);
    let css = sheets.get(resolved);
    if (!css) {
      css = entry.async("text").then((source) => rewriteCssUrls(source, resolved, zip));
      sheets.set(resolved, css);
    }
    chunks.push(scopeEpubCssText(await css, scopeSelector));
  }
  return chunks.join("\n");
}

async function sanitizeChapterDocument(doc: Document, zip: JSZip, chapterPath: string): Promise<void> {
  for (const el of Array.from(doc.querySelectorAll("*"))) {
    const tag = el.tagName.toUpperCase();
    if (DISCARD_TAGS.has(tag)) { el.remove(); continue; }
    if (!el.hasAttributes()) continue;
    for (const { name, value } of Array.from(el.attributes)) {
      if (/^on/i.test(name) || ((name === "href" || name === "xlink:href") && /^(?:javascript:|data:text\/html)/i.test(value.trim()))) {
        el.removeAttribute(name);
      } else if (name === "srcset") {
        const entries = await Promise.all(value.split(",").map(async (entry) => {
          const [url, desc] = entry.trim().split(/\s+/, 2);
          const resolved = (await resolveAssetUrl(url, chapterPath, zip)) ?? url;
          return desc ? `${resolved} ${desc}` : resolved;
        }));
        el.setAttribute(name, entries.join(", "));
      } else if (name === "style") {
        el.setAttribute(name, await rewriteCssUrls(value, chapterPath, zip));
      } else if (name === "src" || name === "xlink:href" || (name === "href" && (tag === "IMAGE" || tag === "USE"))) {
        const resolved = await resolveAssetUrl(value, chapterPath, zip);
        if (resolved) el.setAttribute(name, resolved);
      }
    }
  }
}

async function rewriteCssUrls(cssText: string, basePath: string, zip: JSZip): Promise<string> {
  let result = cssText;
  for (const match of cssText.matchAll(/url\((.*?)\)/g)) {
    const resolved = await resolveAssetUrl(match[1].trim().replace(/^['"]|['"]$/g, ""), basePath, zip);
    if (resolved) result = result.replace(match[0], `url("${resolved}")`);
  }
  return result;
}

function normalizeChapter(body: Element | null, chapterPath: string): NormalizedBlock[] {
  if (!body) return [];
  const blocks: NormalizedBlock[] = [];
  let pendingAnchorIds: string[] = [];
  let lastWasSpacer = true;

  const pushBlock = (block: NormalizedBlock, isSpacer = false): void => {
    if (isSpacer && lastWasSpacer) return;
    blocks.push(pendingAnchorIds.length ? { ...block, sourceHtml: injectAnchorMarkers(block.sourceHtml, pendingAnchorIds) } : block);
    pendingAnchorIds = [];
    lastWasSpacer = isSpacer;
  };

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text) {
        const order = blocks.length;
        const blockId = `${chapterPath}::${order}`;
        pushBlock({
          blockId, kind: "p", tagName: "p", sourceHtml: `<p>${escapeHtml(text)}</p>`,
          sourceText: text, translatable: true, order, sentenceIds: createSentenceIds(blockId, text),
        });
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    const isLeafContainer = ["DIV", "SECTION", "ARTICLE", "ASIDE"].includes(tag) &&
      !Array.from(el.children).some((c) => STRUCTURAL_TAGS.has(c.tagName.toUpperCase())) &&
      (!!(el.textContent ?? "").trim() || !!el.querySelector("img, svg, figure, image, br"));
    if (CONTAINER_TAGS.has(tag) && !isLeafContainer) {
      const id = el.getAttribute("id");
      if (id) pendingAnchorIds.push(id);
      for (const child of Array.from(el.childNodes)) visit(child);
      return;
    }

    for (const part of splitOnBlankLines(el)) {
      const block = elementToBlock(part, chapterPath, blocks.length);
      if (block) {
        const partTag = part.tagName.toUpperCase();
        const isSpacer = partTag !== "IMG" && partTag !== "SVG" && partTag !== "HR" &&
          !(part.textContent ?? "").trim() && !part.querySelector("img, svg, figure, image");
        pushBlock(block, isSpacer);
      } else {
        for (const c of [part, ...Array.from(part.querySelectorAll("[id], [name]"))]) {
          const id = c.getAttribute("id") ?? c.getAttribute("name");
          if (id) pendingAnchorIds.push(id);
        }
      }
    }
  };

  for (const child of Array.from(body.childNodes)) visit(child);
  return blocks;
}

function splitOnBlankLines(element: Element): Element[] {
  if (element.childElementCount < 2 || NON_SPLITTABLE_TAGS.has(element.tagName.toUpperCase())) return [element];
  const isBr = (n: Node) => n.nodeType === Node.ELEMENT_NODE && (n as Element).tagName.toUpperCase() === "BR";
  const children = Array.from(element.childNodes);
  const groups: Node[][] = [];
  let current: Node[] = [];

  for (let i = 0; i < children.length; ) {
    if (!isBr(children[i])) { current.push(children[i++]); continue; }
    const run: Node[] = [];
    let breakCount = 0;
    while (i < children.length) {
      const c = children[i];
      if (isBr(c)) breakCount += 1;
      else if (!(c.nodeType === Node.TEXT_NODE && !(c.textContent ?? "").trim())) break;
      run.push(c);
      i += 1;
    }
    if (breakCount >= 2 && current.some(hasRenderableContent)) { groups.push(current); current = []; }
    else current.push(...run);
  }
  if (current.length) groups.push(current);

  const parts = groups.filter((g) => g.some(hasRenderableContent));
  if (parts.length < 2) return [element];
  return parts.map((group, idx) => {
    const wrapper = element.cloneNode(false) as Element;
    if (idx > 0) wrapper.removeAttribute("id");
    for (const node of group) wrapper.appendChild(node.cloneNode(true));
    return wrapper;
  });
}

function hasRenderableContent(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return !!(node.textContent ?? "").trim();
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element;
  return !!(el.textContent ?? "").trim() || !!el.querySelector("img, svg, image");
}

function injectAnchorMarkers(sourceHtml: string, anchorIds: string[]): string {
  const doc = new DOMParser().parseFromString(sourceHtml, "text/html");
  const root = doc.body.firstElementChild;
  if (!root) return sourceHtml;
  for (const id of [...anchorIds].reverse()) {
    if (doc.getElementById(id)) continue;
    const anchor = doc.createElement("a");
    anchor.setAttribute("id", id);
    anchor.setAttribute("data-anchor-marker", "true");
    root.insertBefore(anchor, root.firstChild);
  }
  return root.outerHTML;
}

function elementToBlock(element: Element, chapterPath: string, order: number): NormalizedBlock | undefined {
  const blockId = `${chapterPath}::${order}`;
  const sourceHtml = element.outerHTML;
  const text = collectTextWithBreaks(element);
  const sourceText = text.replace(/\s+/g, " ").replace(/(?:\s*\u0000\s*)+/g, "\n").trim();
  const tagName = element.tagName.toLowerCase();
  const kind: NormalizedBlock["kind"] = BLOCK_KINDS.has(tagName) ? (tagName as NormalizedBlock["kind"]) : "generic";
  const translatable = kind !== "img" && kind !== "hr" && !!sourceText;
  if (!translatable && kind !== "hr" && tagName !== "img" && tagName !== "svg" && tagName !== "br" &&
      !element.querySelector("img, svg, figure, image, br")) return undefined;

  if (kind === "img") {
    return { blockId, kind, tagName, sourceHtml, sourceText: element.getAttribute("alt") ?? sourceText, translatable, order };
  }
  return {
    blockId, kind, tagName, sourceHtml, sourceText, translatable, order,
    indented: /^\s/.test(text.replaceAll(LINE_BREAK_MARKER, "")),
    sentenceIds: translatable ? createSentenceIds(blockId, sourceText) : undefined,
  };
}

function collectTextWithBreaks(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (tag === "BR") return LINE_BREAK_MARKER;
  if (tag === "RT" || tag === "RP") return "";
  const only = el.firstChild;
  const inner = only?.nodeType === Node.TEXT_NODE && !only.nextSibling
    ? only.textContent ?? ""
    : Array.from(el.childNodes).map(collectTextWithBreaks).join("");
  return STRUCTURAL_TAGS.has(tag) ? `${LINE_BREAK_MARKER}${inner}${LINE_BREAK_MARKER}` : inner;
}

async function resolveAssetUrl(rawUrl: string, basePath: string, zip: JSZip): Promise<string | undefined> {
  if (!rawUrl || rawUrl.startsWith("#") || /^data:/i.test(rawUrl) || /^[a-z]+:/i.test(rawUrl)) return rawUrl;
  const [pathPart, fragment] = rawUrl.split("#", 2);
  const resolved = resolvePath(basePath, pathPart);
  const suffix = /\.([a-z0-9]+)$/i.exec(resolved)?.[1].toLowerCase() ?? "";
  const dataUrl = await zipAssetToDataUrl(zip, resolved, MIME_TYPES[suffix] ?? "application/octet-stream");
  return fragment && dataUrl ? `${dataUrl}#${fragment}` : dataUrl;
}

const zipAssetToDataUrl = async (zip: JSZip, assetPath: string, mediaType: string): Promise<string | undefined> => {
  const asset = zip.file(assetPath);
  return asset ? `data:${mediaType};base64,${await asset.async("base64")}` : undefined;
};

const chapterIdFromHref = (bookId: string, href: string, order: number): string =>
  `${order + 1}-${bookId.slice(0, 8)}-${href.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(-48) || "chapter"}`;
