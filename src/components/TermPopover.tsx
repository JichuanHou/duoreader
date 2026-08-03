import { useEffect, useRef, useState, type KeyboardEvent } from "react";

export interface TermDraft {
  sourceTerm: string;
  targetTerm: string;
  x: number;
  y: number;
}

interface TermPopoverProps {
  draft: TermDraft;
  onConfirm: (sourceTerm: string, targetTerm: string) => void;
  onDismiss: () => void;
}

/**
 * Pinning a term at the moment you trip over it, with the paragraph still in
 * front of you, is the natural way to build a glossary — so the reading pane
 * itself is the entry point rather than a form in the sidebar.
 */
export function TermPopover({ draft, onConfirm, onDismiss }: TermPopoverProps) {
  const [targetTerm, setTargetTerm] = useState(draft.targetTerm);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTargetTerm(draft.targetTerm);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [draft.sourceTerm, draft.targetTerm]);

  useEffect(() => {
    const handleKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        onDismiss();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onDismiss]);

  const confirm = (): void => {
    const next = targetTerm.trim();
    if (!next) {
      return;
    }
    onConfirm(draft.sourceTerm, next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      confirm();
    }
  };

  return (
    <div
      className="term-popover"
      style={{ left: draft.x, top: draft.y }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <span className="term-popover-source">{draft.sourceTerm}</span>
      <span className="term-arrow">→</span>
      <input
        ref={inputRef}
        className="term-target"
        value={targetTerm}
        placeholder="Translation"
        onChange={(event) => setTargetTerm(event.target.value)}
        onKeyDown={handleKeyDown}
        aria-label={`Translation for ${draft.sourceTerm}`}
      />
      <button className="button compact" type="button" onClick={confirm} disabled={!targetTerm.trim()}>
        Pin
      </button>
    </div>
  );
}
