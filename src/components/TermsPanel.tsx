import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { GlossaryEntry, TermStatus } from "../app/types";
import { termStatus, type GlossaryConflict, type TermContradiction } from "../services/glossary";
import { Icon } from "./Icon";

interface TermsPanelProps {
  terms: GlossaryEntry[];
  conflicts: GlossaryConflict[];
  contradictions: TermContradiction[];
  fixingTerm?: string;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onSetStatus: (entry: GlossaryEntry, status: TermStatus) => void;
  onFixConflict: (conflict: GlossaryConflict) => void;
  onResolveContradiction: (contradiction: TermContradiction, targetTerm: string) => void;
  onClose: () => void;
}

export function TermsPanel({
  terms, conflicts, contradictions, fixingTerm,
  onRetarget, onSetStatus, onFixConflict, onResolveContradiction, onClose,
}: TermsPanelProps) {
  const [filter, setFilter] = useState("");
  const [showDismissed, setShowDismissed] = useState(false);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});

  const conflictBySource = new Map(conflicts.map(c => [c.sourceTerm, c]));
  const active = terms.filter(e => termStatus(e) !== "dismissed");
  const conflictRows = active
    .map(entry => ({ entry, conflict: conflictBySource.get(entry.sourceTerm) }))
    .filter((r): r is { entry: GlossaryEntry; conflict: GlossaryConflict } => !!r.conflict && !ignored.includes(r.entry.id))
    .sort((a, b) => b.conflict.mismatchedCount - a.conflict.mismatchedCount);
  const pinnedRows = active
    .filter(e => !conflictBySource.has(e.sourceTerm))
    .sort((a, b) => a.sourceTerm.localeCompare(b.sourceTerm));
  const dismissed = terms.filter(e => termStatus(e) === "dismissed");
  const liveContradictions = contradictions.filter(item => !ignored.includes(`contradiction:${item.word}`));

  const needle = filter.trim().toLowerCase();
  const matches = (e: GlossaryEntry) => !needle || [e.sourceTerm, e.targetTerm, ...(e.aliases ?? [])].some(v => v.toLowerCase().includes(needle));
  const needsCount = conflictRows.length + liveContradictions.length;
  const visibleConflicts = conflictRows.filter(r => matches(r.entry));
  const visibleContradictions = liveContradictions.filter(item => !needle || item.word.includes(needle) || item.entries.some(matches));
  const visiblePinned = pinnedRows.filter(matches);
  const visibleDismissed = dismissed.filter(matches);

  const sectionHead = (label: string, count: number, accent = false) => (
    <div className={accent ? "terms-section-head accent" : "terms-section-head"}>
      <h6>{label}</h6><span className="rule" /><span className="fig terms-section-count">{String(count).padStart(2, "0")}</span>
    </div>
  );

  const statusBtn = (label: "Dismiss" | "Restore", entry: GlossaryEntry) => (
    <button
      className="icon-button term-icon" type="button" title={label} aria-label={`${label} ${entry.sourceTerm}`}
      onClick={() => onSetStatus(entry, label === "Dismiss" ? "dismissed" : "confirmed")}
    >
      <Icon name={label === "Dismiss" ? "x" : "check"} size={12} strokeWidth={2} />
    </button>
  );

  return (
    <div className="terms-rail-inner">
      <div className="terms-rail-head">
        <div className="terms-rail-title">
          <h4>Book terms</h4>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Close terms" title="Close">
            <Icon name="x" size={15} />
          </button>
        </div>
        {terms.length > 6 && (
          <div className="search-field">
            <Icon name="search" size={14} />
            <input className="input" type="search" value={filter} placeholder="Search terms" aria-label="Search terms"
              onChange={e => setFilter(e.target.value)} onKeyDown={e => { if (e.key === "Escape") setFilter(""); }} />
          </div>
        )}
      </div>

      {(visibleConflicts.length > 0 || visibleContradictions.length > 0) && (
        <section className="terms-section">
          {sectionHead("Needs your call", needsCount, true)}
          {visibleConflicts.map(({ entry, conflict }) => {
            const fixing = fixingTerm === entry.sourceTerm;
            return (
              <div className="term-call" key={entry.id}>
                <div className="term-call-head"><span className="term-call-source">{entry.sourceTerm}</span><span className="term-call-kind">Conflict</span></div>
                <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target underline" />
                <p className="term-call-note">
                  {conflict.mismatchedCount} paragraph{conflict.mismatchedCount === 1 ? "" : "s"} used{" "}
                  <span className="term-call-observed">{conflict.observedTerms.length ? conflict.observedTerms.join("、") : "another rendering"}</span>.
                </p>
                <div className="term-call-actions">
                  <button className="button compact" type="button" onClick={() => onFixConflict(conflict)} disabled={fixing}>
                    {fixing ? "Updating…" : `Update ${conflict.mismatchedCount}`}
                  </button>
                  <button className="button ghost compact" type="button" onClick={() => setIgnored(cur => [...cur, entry.id])}>Ignore</button>
                </div>
              </div>
            );
          })}
          {visibleContradictions.map(item => {
            const id = `contradiction:${item.word}`;
            const options = Array.from(new Set(item.entries.map(e => e.targetTerm)));
            const choice = choices[id] ?? options[0] ?? "";
            return (
              <div className="term-call" key={id}>
                <div className="term-call-head"><span className="term-call-source">{item.word}</span><span className="term-call-kind">Two spellings</span></div>
                {options.map(option => (
                  <label className="radio term-call-option" key={option}>
                    <input type="radio" name={`contradiction-${item.word}`} checked={choice === option} onChange={() => setChoices(c => ({ ...c, [id]: option }))} />
                    <span className="dot" /><span>{option}</span>
                    <span className="term-call-option-source">{item.entries.filter(e => e.targetTerm === option).map(e => e.sourceTerm).join(", ")}</span>
                  </label>
                ))}
                <div className="term-call-actions">
                  <button className="button ghost compact" type="button" onClick={() => onResolveContradiction(item, choice)} disabled={!choice}>
                    Apply to {item.entries.length === 2 ? "both" : `all ${item.entries.length}`}
                  </button>
                  <button className="button ghost compact" type="button" onClick={() => setIgnored(cur => [...cur, id])}>Ignore</button>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {(visiblePinned.length > 0 || visibleDismissed.length > 0) && (
        <section className="terms-section">
          {sectionHead("Pinned", visiblePinned.length)}
          {visiblePinned.map(entry => (
            <div className="term-agreed" key={entry.id}>
              <span className="term-agreed-source" title={entry.note}>{entry.sourceTerm}</span>
              <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target agreed" />
              {statusBtn("Dismiss", entry)}
            </div>
          ))}
          {showDismissed && visibleDismissed.map(entry => (
            <div className="term-agreed dismissed" key={entry.id}>
              <span className="term-agreed-source">{entry.sourceTerm}</span>
              <span className="term-agreed-target">{entry.targetTerm}</span>
              {statusBtn("Restore", entry)}
            </div>
          ))}
          {visibleDismissed.length > 0 && (
            <button className="button ghost terms-more" type="button" onClick={() => setShowDismissed(cur => !cur)}>
              {showDismissed ? "Hide dismissed" : `${visibleDismissed.length} dismissed`}
            </button>
          )}
        </section>
      )}

      {!visibleConflicts.length && !visibleContradictions.length && !visiblePinned.length && (
        <p className="terms-note muted">
          {needle
            ? `No term matches “${filter.trim()}”.`
            : "Book terminology is managed automatically by the book dossier. Select any word in the source text to override its translation."}
        </p>
      )}

      <div className="terms-rail-foot">
        <p className="muted">Select any word in the source text to pin a custom translation.</p>
      </div>
    </div>
  );
}

function TermTargetInput({ entry, onRetarget, className }: {
  entry: GlossaryEntry; onRetarget: (entry: GlossaryEntry, targetTerm: string) => void; className: string;
}) {
  const [draft, setDraft] = useState(entry.targetTerm);
  const committedRef = useRef(entry.targetTerm);
  const abandonRef = useRef(false);
  useEffect(() => { setDraft(entry.targetTerm); committedRef.current = entry.targetTerm; }, [entry.id, entry.targetTerm]);

  const commit = () => {
    if (abandonRef.current) { abandonRef.current = false; return setDraft(committedRef.current); }
    const next = draft.trim();
    if (!next || next === committedRef.current) return setDraft(committedRef.current);
    committedRef.current = next;
    onRetarget(entry, next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); e.currentTarget.blur(); }
    else if (e.key === "Escape") { abandonRef.current = true; setDraft(committedRef.current); e.currentTarget.blur(); }
  };
  return <input className={className} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={onKeyDown} aria-label={`Translation for ${entry.sourceTerm}`} />;
}
