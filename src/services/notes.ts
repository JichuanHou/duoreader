import type { ChapterRecord, NormalizedBlock } from "../app/types";
import { resolvePath } from "./utils";

/** A note can belong to a different chapter from the one containing its reference. */
export interface NoteTarget {
  chapter: ChapterRecord;
  block: NormalizedBlock;
  /** The reference as printed — [4], ①, ※1 — which titles the popover. */
  marker: string;
  /**
   * What the note's return links say — "BACK TO NOTE REFERENCE 1", or the
   * repeated marker. They are a way back to the page, and there is no way back
   * to offer when the note never left it, so they are not part of the note.
   */
  backLinkTexts: string[];
}

// Restrict markers to short symbols or numerals. Calibre contents links can also be reciprocal.
const NOTE_MARKER = /^[[(（【〔]?\s*[\d０-９①-⑳⒈-⒛*＊※注†‡.-]{1,4}\s*[\])）】〕]?$/u;

export function looksLikeNoteMarker(text: string): boolean {
  const trimmed = text.trim();
  return !!trimmed && NOTE_MARKER.test(trimmed);
}

/** Require both a printed note marker and a link back to the reference document. */
export function findNote(args: {
  /** The href as written in the book. */
  href: string;
  /** The document the reference is printed in, which the note must point back at. */
  sourceDocument: string;
  linkText: string;
  chapterOfDocument: (document: string) => ChapterRecord | undefined;
}): NoteTarget | null {
  if (!looksLikeNoteMarker(args.linkText)) {
    return null;
  }

  const [pathPart, fragment = ""] = args.href.split("#", 2);
  if (!fragment) {
    return null;
  }

  const targetDocument = pathPart ? resolvePath(args.sourceDocument, pathPart) : args.sourceDocument;
  const chapter = args.chapterOfDocument(targetDocument);
  if (!chapter) {
    return null;
  }

  const anchorId = decodeURIComponent(fragment);
  for (const block of chapter.blocks) {
    if (documentOfBlock(block) !== targetDocument || !block.sourceHtml.includes(anchorId)) continue;
    const parsed = new DOMParser().parseFromString(block.sourceHtml, "text/html");
    const anchor = parsed.getElementById(anchorId) ?? parsed.querySelector(`[name="${cssQuote(anchorId)}"]`);
    if (!anchor) continue;

    const backLinkTexts = backLinksIn(parsed, targetDocument, args.sourceDocument);
    return backLinkTexts.length ? { chapter, block, marker: args.linkText.trim(), backLinkTexts } : null;
  }
  return null;
}

/** Which of the book's documents a block was read from, per its id. */
export function documentOfBlock(block: NormalizedBlock): string {
  const separator = block.blockId.indexOf("::");
  return separator > 0 ? block.blockId.slice(0, separator) : "";
}

function backLinksIn(parsed: Document, noteDocument: string, sourceDocument: string): string[] {
  return Array.from(parsed.querySelectorAll("a[href]"))
    .filter((anchor) => {
      const [pathPart] = (anchor.getAttribute("href") ?? "").split("#", 2);
      // A bare fragment points inside the note's own document, which is a
      // return link only when the reference was printed there too.
      return pathPart
        ? resolvePath(noteDocument, pathPart) === sourceDocument
        : noteDocument === sourceDocument;
    })
    .map((anchor) => (anchor.textContent ?? "").trim())
    .filter(Boolean);
}

/** Strip navigation text from newly requested notes and previously stored translations. */
export function noteBodyText(text: string, marker: string, backLinkTexts: string[] = []): string {
  let body = text.trim();
  if (body.startsWith(marker)) {
    body = body.slice(marker.length).trim();
  }
  for (const backLink of backLinkTexts) {
    if (backLink && body.endsWith(backLink)) {
      body = body.slice(0, -backLink.length).trim();
    }
  }
  return body;
}

function cssQuote(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

/** Collect each referenced note once, including notes kept in a separate spine document. */
export function collectChapterNotes(args: {
  chapter: ChapterRecord;
  chapterOfDocument: (document: string) => ChapterRecord | undefined;
}): NoteTarget[] {
  const found = new Map<string, NoteTarget>();

  for (const block of args.chapter.blocks) {
    if (!block.sourceHtml.includes("<a")) {
      continue;
    }
    const sourceDocument = documentOfBlock(block) || args.chapter.href;
    const parsed = new DOMParser().parseFromString(block.sourceHtml, "text/html");
    for (const anchor of Array.from(parsed.querySelectorAll("a[href]"))) {
      const note = findNote({
        href: anchor.getAttribute("href") ?? "",
        sourceDocument,
        linkText: anchor.textContent ?? "",
        chapterOfDocument: args.chapterOfDocument,
      });
      if (note) {
        // One note referred to twice is one note to translate.
        found.set(`${note.chapter.chapterId}::${note.block.blockId}`, note);
      }
    }
  }

  return Array.from(found.values());
}
