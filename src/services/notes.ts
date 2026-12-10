import type { ChapterRecord, NormalizedBlock } from "../app/types";
import { resolvePath } from "./utils";

export interface NoteTarget { chapter: ChapterRecord; block: NormalizedBlock; marker: string; backLinkTexts: string[]; }
const NOTE_MARKER = /^[[(（【〔]?\s*[\d０-９①-⑳⒈-⒛*＊※注†‡.-]{1,4}\s*[\])）】〕]?$/u;

export function findNote(args: {
  href: string; sourceDocument: string; linkText: string;
  chapterOfDocument: (document: string) => ChapterRecord | undefined;
}): NoteTarget | null {
  const marker = args.linkText.trim();
  const [pathPart, fragment = ""] = args.href.split("#", 2);
  if (!marker || !NOTE_MARKER.test(marker) || !fragment) return null;

  const targetDocument = pathPart ? resolvePath(args.sourceDocument, pathPart) : args.sourceDocument;
  const chapter = args.chapterOfDocument(targetDocument);
  if (!chapter) return null;

  let anchorId = fragment;
  try { anchorId = decodeURIComponent(fragment); } catch {}
  for (const block of chapter.blocks) {
    if (documentOfBlock(block) !== targetDocument || !block.sourceHtml.includes(anchorId)) continue;
    const parsed = new DOMParser().parseFromString(block.sourceHtml, "text/html");
    if (!parsed.getElementById(anchorId) && !parsed.querySelector(`[name="${CSS.escape(anchorId)}"]`)) continue;
    const backLinkTexts = Array.from(parsed.querySelectorAll("a[href]"))
      .filter((a) => {
        const [p] = (a.getAttribute("href") ?? "").split("#", 2);
        return p ? resolvePath(targetDocument, p) === args.sourceDocument : targetDocument === args.sourceDocument;
      })
      .map((a) => (a.textContent ?? "").trim()).filter(Boolean);
    return backLinkTexts.length ? { chapter, block, marker, backLinkTexts } : null;
  }
  return null;
}

export function documentOfBlock(block: NormalizedBlock): string {
  const sep = block.blockId.indexOf("::");
  return sep > 0 ? block.blockId.slice(0, sep) : "";
}

export function noteBodyText(text: string, marker: string, backLinkTexts: string[] = []): string {
  let body = text.trim();
  if (body.startsWith(marker)) body = body.slice(marker.length).trim();
  for (const backLink of backLinkTexts) {
    if (backLink && body.endsWith(backLink)) body = body.slice(0, -backLink.length).trim();
  }
  return body;
}

export function collectChapterNotes(args: {
  chapter: ChapterRecord; chapterOfDocument: (document: string) => ChapterRecord | undefined;
}): NoteTarget[] {
  const found = new Map<string, NoteTarget>();
  for (const block of args.chapter.blocks) {
    if (!block.sourceHtml.includes("<a")) continue;
    const sourceDocument = documentOfBlock(block) || args.chapter.href;
    const parsed = new DOMParser().parseFromString(block.sourceHtml, "text/html");
    for (const anchor of Array.from(parsed.querySelectorAll("a[href]"))) {
      const note = findNote({
        href: anchor.getAttribute("href") ?? "", sourceDocument,
        linkText: anchor.textContent ?? "", chapterOfDocument: args.chapterOfDocument,
      });
      if (note) found.set(`${note.chapter.chapterId}::${note.block.blockId}`, note);
    }
  }
  return Array.from(found.values());
}
