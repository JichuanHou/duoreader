import { useEffect, useRef, useState } from "react";

export interface TermDraft {
  sourceTerm: string;
  targetTerm: string;
  x: number;
  y: number;
}

export function TermPopover({
  draft, onConfirm, onDismiss,
}: {
  draft: TermDraft;
  onConfirm: (sourceTerm: string, targetTerm: string) => void;
  onDismiss: () => void;
}) {
  const [targetTerm, setTargetTerm] = useState(draft.targetTerm);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTargetTerm(draft.targetTerm);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [draft.sourceTerm, draft.targetTerm]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onDismiss(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  const confirm = () => {
    const next = targetTerm.trim();
    if (next) onConfirm(draft.sourceTerm, next);
  };

  return (
    <div className="term-popover" style={{ left: draft.x, top: draft.y }} onMouseDown={e => e.stopPropagation()}>
      <span className="term-popover-source">{draft.sourceTerm}</span>
      <span className="term-arrow">→</span>
      <input
        ref={inputRef} className="term-target" value={targetTerm} placeholder="Translation"
        onChange={e => setTargetTerm(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); confirm(); } }}
        aria-label={`Translation for ${draft.sourceTerm}`}
      />
      <button className="button compact" type="button" onClick={confirm} disabled={!targetTerm.trim()}>Pin</button>
    </div>
  );
}
