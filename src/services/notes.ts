import type { ChapterRecord, NormalizedBlock } from "../app/types";
import { resolvePath } from "./utils";

/**
 * A note the reader has clicked through to, and where it lives.
 *
 * The chapter is carried because a note is almost never in the chapter being
 * read: books keep their notes in a file of their own, which the contents do
 * not name, so it is some other chapter's block entirely.
 */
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

/**
 * What a note reference looks like where it is printed: a bracketed or bare
 * numeral, a circled digit, a dagger, an asterisk. Deliberately narrow.
 *
 * This is the test that separates a note from a table of contents. Books
 * converted by Calibre link their contents both ways — the contents page names
 * the chapter and the chapter names it back — which is exactly the shape a note
 * and its return link have. What differs is what the link says: a note is
 * marked, a chapter is titled.
 */
const NOTE_MARKER = /^[[(（【〔]?\s*[\d０-９①-⑳⒈-⒛*＊※注†‡.-]{1,4}\s*[\])）】〕]?$/u;

export function looksLikeNoteMarker(text: string): boolean {
  const trimmed = text.trim();
  return !!trimmed && NOTE_MARKER.test(trimmed);
}

/**
 * The note a link leads to, or nothing if the link is not a note reference.
 *
 * Two things have to hold. The link has to be marked rather than titled, and
 * the block it lands on has to link back to the document the reference was
 * printed in — a note points at its own reference, which is what makes the
 * round trip work in books that have it and what makes the pair identifiable
 * in books that never say "noteref" at all. Neither test alone is enough:
 * across the shelf the mutual link caught 636 notes and also 16 contents
 * entries, and the two together caught the 636 and none of the 16.
 *
 * epub:type="noteref" would settle it outright and appears in none of the
 * books this was measured against, so it is not what this leans on.
 */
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
  const block = chapter.blocks.find(
    (candidate) =>
      documentOfBlock(candidate) === targetDocument &&
      // The id has to appear literally before it is worth parsing for: a
      // chapter gathering a notes file is hundreds of blocks, and every note
      // in the chapter being read would otherwise parse all of them.
      candidate.sourceHtml.includes(anchorId) &&
      containsAnchor(candidate.sourceHtml, anchorId),
  );
  if (!block) {
    return null;
  }

  const backLinkTexts = backLinksIn(block.sourceHtml, targetDocument, args.sourceDocument);
  if (!backLinkTexts.length) {
    return null;
  }

  return { chapter, block, marker: args.linkText.trim(), backLinkTexts };
}

/** Which of the book's documents a block was read from, per its id. */
export function documentOfBlock(block: NormalizedBlock): string {
  const separator = block.blockId.indexOf("::");
  return separator > 0 ? block.blockId.slice(0, separator) : "";
}

function containsAnchor(sourceHtml: string, id: string): boolean {
  const parsed = new DOMParser().parseFromString(sourceHtml, "text/html");
  return !!parsed.getElementById(id) || !!parsed.querySelector(`[name="${cssQuote(id)}"]`);
}

/**
 * The note's links back to the document its reference is printed in, by their
 * text. Empty means the block is not a note: pointing at its own reference is
 * what identifies one.
 */
function backLinksIn(sourceHtml: string, noteDocument: string, sourceDocument: string): string[] {
  const parsed = new DOMParser().parseFromString(sourceHtml, "text/html");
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

/**
 * The note as it reads, without the parts that are only there to be clicked:
 * the marker, which titles the popover instead, and the return link, which
 * this arrangement has no use for. Left in, one book's notes each ended
 * "BACK TO NOTE REFERENCE 1" inside a card that had never left the reference.
 *
 * Applied to the translation too. The model is given the note as the book
 * prints it and renders every word of it, return link included.
 */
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

/**
 * Every note the chapter refers to, once each.
 *
 * Notes are the part of a book that stays untranslated: they live in a file
 * the contents do not name, so a reader never opens it and never presses
 * Translate on it. Gathering them from the chapter that refers to them is what
 * lets translating the chapter carry its notes along.
 */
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
