import { useEffect, useLayoutEffect, useRef, useState } from "react";

const EDGE_MARGIN = 12;

export interface NoteDraft {
  marker: string;
  sourceText: string;
  translatedText?: string;
  /** The chapter the note lives in, so it can be translated from here. */
  chapterId: string;
  blockId: string;
  /** The note's own return links, which are not part of what it says. */
  backLinkTexts: string[];
  x: number;
  y: number;
}

interface NotePopoverProps {
  draft: NoteDraft;
  translating: boolean;
  onTranslate: (draft: NoteDraft) => void;
  onDismiss: () => void;
}

/**
 * A note, where it is referred to.
 *
 * Notes are printed at the back of the book and read in the middle of a
 * sentence, which is why every edition invents some way of getting there and
 * back. Here there is nowhere to go: the note is shown beside the mark and
 * dismissed, so the place in the sentence is never left at all.
 *
 * Both languages, like everything else on the page. A note is the one part of
 * a book most likely to be left untranslated — it lives in a file the contents
 * do not name, so it is not somewhere a reader would ever navigate to and press
 * Translate — hence the offer to translate this one, here, for one request.
 */
export function NotePopover({ draft, translating, onTranslate, onDismiss }: NotePopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ left: draft.x, top: draft.y });

  /**
   * Held inside the window. Notes are referred to at the end of a line and at
   * the foot of a page as readily as anywhere else, so opening at the mark
   * alone would put a 420px card off the right edge or below the fold; a note
   * that has to be scrolled to is the thing this was meant to avoid. Measured
   * rather than guessed, because the height depends on how long the note is.
   */
  useLayoutEffect(() => {
    const element = popoverRef.current;
    if (!element) {
      return;
    }
    const { width, height } = element.getBoundingClientRect();
    const left = Math.max(EDGE_MARGIN, Math.min(draft.x, window.innerWidth - width - EDGE_MARGIN));
    // Above the mark when there is no room below, so the reference stays visible.
    const below = draft.y + height + EDGE_MARGIN <= window.innerHeight;
    const top = below
      ? draft.y
      : Math.max(EDGE_MARGIN, window.innerHeight - height - EDGE_MARGIN);
    setPosition({ left, top });
  }, [draft.x, draft.y, draft.blockId, draft.translatedText]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onDismiss();
      }
    };
    // Scrolling the page closes it: the card is placed against its mark and
    // then stays where it was put, so reading on would leave a note hanging
    // over a paragraph it has nothing to do with. Scrolling the note is not
    // that — a long note is read by scrolling it, and closing the thing being
    // read was the whole of the gesture's effect.
    const handleScroll = (event: Event): void => {
      if (popoverRef.current?.contains(event.target as Node)) {
        return;
      }
      onDismiss();
    };
    window.addEventListener("keydown", handleKey);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [onDismiss]);

  return (
    <div
      ref={popoverRef}
      className="note-popover"
      style={position}
      role="dialog"
      aria-label={`Note ${draft.marker}`}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="note-popover-head">
        <span className="note-popover-marker">{draft.marker}</span>
        <button className="icon-button note-popover-close" type="button" onClick={onDismiss} aria-label="Close note">
          ×
        </button>
      </div>

      {/* Beside, not below — the page reads in two columns and so does this.
          Until there is a translation there is only one column to set. */}
      <div className={`note-popover-body${draft.translatedText ? " paired" : ""}`}>
        <p className="note-popover-source">{draft.sourceText}</p>
        {draft.translatedText ? (
          <p className="note-popover-translation">{draft.translatedText}</p>
        ) : null}
      </div>

      {draft.translatedText ? null : (
        <div className="note-popover-actions">
          <span className="fig muted">Not translated</span>
          <button
            className="button ghost compact"
            type="button"
            disabled={translating}
            onClick={() => onTranslate(draft)}
          >
            {translating ? "Translating…" : "Translate this note"}
          </button>
        </div>
      )}
    </div>
  );
}
