import { useEffect, useLayoutEffect, useRef, useState } from "react";

const EDGE_MARGIN = 12;

export interface NoteDraft {
  marker: string;
  sourceText: string;
  translatedText?: string;
  chapterId: string;
  blockId: string;
  backLinkTexts: string[];
  x: number;
  y: number;
}

export function NotePopover({
  draft, translating, sourceOnly = false, onTranslate, onDismiss,
}: {
  draft: NoteDraft;
  translating: boolean;
  sourceOnly?: boolean;
  onTranslate: (draft: NoteDraft) => void;
  onDismiss: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ left: draft.x, top: draft.y });

  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const left = Math.max(EDGE_MARGIN, Math.min(draft.x, window.innerWidth - width - EDGE_MARGIN));
    const top = draft.y + height + EDGE_MARGIN <= window.innerHeight
      ? draft.y
      : Math.max(EDGE_MARGIN, window.innerHeight - height - EDGE_MARGIN);
    setPosition({ left, top });
  }, [draft.x, draft.y, draft.blockId, draft.translatedText]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onDismiss(); };
    const onScroll = (e: Event) => { if (!popoverRef.current?.contains(e.target as Node)) onDismiss(); };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!popoverRef.current?.contains(target) && !target?.closest("a[href]")) onDismiss();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [onDismiss]);

  return (
    <div
      ref={popoverRef} className="note-popover" style={position} role="dialog"
      aria-label={`Note ${draft.marker}`} onMouseDown={e => e.stopPropagation()}
    >
      <div className="note-popover-head">
        <span className="note-popover-marker">{draft.marker}</span>
        <button className="icon-button note-popover-close" type="button" onClick={onDismiss} aria-label="Close note">×</button>
      </div>
      <div className={`note-popover-body${!sourceOnly && draft.translatedText ? " paired" : ""}`}>
        <p className="note-popover-source">{draft.sourceText}</p>
        {!sourceOnly && draft.translatedText ? <p className="note-popover-translation">{draft.translatedText}</p> : null}
      </div>
      {!sourceOnly && !draft.translatedText && (
        <div className="note-popover-actions">
          <span className="fig muted">Not translated</span>
          <button className="button ghost compact" type="button" disabled={translating} onClick={() => onTranslate(draft)}>
            {translating ? "Translating…" : "Translate this note"}
          </button>
        </div>
      )}
    </div>
  );
}
