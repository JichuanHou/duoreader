import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { BookDossier, GlossaryEntry, TermStatus } from "../app/types";
import { termStatus, type GlossaryConflict, type TermContradiction } from "../services/glossary";
import { Icon } from "./Icon";

interface TermsPanelProps {
  terms: GlossaryEntry[];
  dossier?: BookDossier;
  dossierBusy?: boolean;
  conflicts: GlossaryConflict[];
  contradictions: TermContradiction[];
  fixingTerm?: string;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onPinDossierTerm: (sourceTerm: string, targetTerm: string) => void;
  onSetStatus: (entry: GlossaryEntry, status: TermStatus) => void;
  onFixConflict: (conflict: GlossaryConflict) => void;
  onResolveContradiction: (contradiction: TermContradiction, targetTerm: string) => void;
  onClose: () => void;
}

export function TermsPanel({
  terms, dossier, dossierBusy, conflicts, contradictions, fixingTerm,
  onRetarget, onPinDossierTerm, onSetStatus, onFixConflict, onResolveContradiction, onClose,
}: TermsPanelProps) {
  const [filter, setFilter] = useState("");
  const [showDismissed, setShowDismissed] = useState(false);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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
  const overriddenSources = new Set(terms.map(e => e.sourceTerm.trim().toLowerCase()));
  const dossierTerms = (dossier?.terms ?? []).filter(t => !overriddenSources.has(t.source.trim().toLowerCase()));

  const needle = filter.trim().toLowerCase();
  const matches = (e: GlossaryEntry) => !needle || [e.sourceTerm, e.targetTerm, ...(e.aliases ?? [])].some(v => v.toLowerCase().includes(needle));
  const matchesDossier = (t: { source: string; target: string }) =>
    !needle || t.source.toLowerCase().includes(needle) || t.target.toLowerCase().includes(needle);
  const needsCount = conflictRows.length + liveContradictions.length;
  const visibleConflicts = conflictRows.filter(r => matches(r.entry));
  const visibleContradictions = liveContradictions.filter(item => !needle || item.word.includes(needle) || item.entries.some(matches));
  const visiblePinned = pinnedRows.filter(matches);
  const visibleDismissed = dismissed.filter(matches);
  const visibleDossierTerms = dossierTerms.filter(matchesDossier);
  const totalTermCount = terms.length + dossierTerms.length;

  const sectionHead = (label: string, count?: number, accent = false) => (
    <div className={accent ? "terms-section-head accent" : "terms-section-head"}>
      <h6>{label}</h6>
      {count !== undefined && <span className="fig terms-section-count">{count}</span>}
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
        {totalTermCount > 6 && (
          <div className="search-field">
            <Icon name="search" size={14} />
            <input className="input" type="search" value={filter} placeholder="Search terms" aria-label="Search terms"
              onChange={e => setFilter(e.target.value)} onKeyDown={e => { if (e.key === "Escape") setFilter(""); }} />
          </div>
        )}
      </div>

      <div className="terms-rail-body">
      {dossierBusy && <p className="terms-note muted">Analyzing book dossier…</p>}

      {(visibleConflicts.length > 0 || visibleContradictions.length > 0) && (
        <section className="terms-section">
          {sectionHead("Needs your call", needsCount, true)}
          {visibleConflicts.map(({ entry, conflict }) => {
            const fixing = fixingTerm === entry.sourceTerm;
            return (
              <div className="term-call" key={entry.id}>
                <div className="term-call-head"><span className="term-call-source">{entry.sourceTerm}</span><span className="term-call-kind">Conflict</span></div>
                <TermTargetInput id={entry.id} sourceTerm={entry.sourceTerm} value={entry.targetTerm}
                  onCommit={next => onRetarget(entry, next)} className="term-target underline" />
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
          {visiblePinned.length > 0 && (
            <div className="terms-card">
              {visiblePinned.map(entry => (
                <div className="term-agreed" key={entry.id}>
                  <div className="term-agreed-head">
                    <span className="term-agreed-source" title={entry.note}>{entry.sourceTerm}</span>
                    {statusBtn("Dismiss", entry)}
                  </div>
                  <TermTargetInput id={entry.id} sourceTerm={entry.sourceTerm} value={entry.targetTerm}
                    onCommit={next => onRetarget(entry, next)} className="term-target agreed" />
                </div>
              ))}
            </div>
          )}
          {showDismissed && visibleDismissed.length > 0 && (
            <div className="terms-card">
              {visibleDismissed.map(entry => (
                <div className="term-agreed dismissed" key={entry.id}>
                  <div className="term-agreed-head">
                    <span className="term-agreed-source">{entry.sourceTerm}</span>
                    {statusBtn("Restore", entry)}
                  </div>
                  <span className="term-agreed-target">{entry.targetTerm}</span>
                </div>
              ))}
            </div>
          )}
          {visibleDismissed.length > 0 && (
            <button className="button ghost compact terms-more" type="button" onClick={() => setShowDismissed(cur => !cur)}>
              {showDismissed ? "Hide dismissed" : `${visibleDismissed.length} dismissed`}
            </button>
          )}
        </section>
      )}

      {dossier && (
        <section className="terms-section">
          {sectionHead("Book dossier", visibleDossierTerms.length)}
          {!needle && (dossier.voice || dossier.rules.length > 0) && (
            <details className="dossier-notes">
              <summary className="dossier-notes-summary">
                <span>Style &amp; translation notes</span>
                <span className="settings-chevron" aria-hidden="true"><Icon name="chevron-right" size={14} /></span>
              </summary>
              <div className="dossier-notes-body">
                {dossier.voice && <p className="dossier-voice">{dossier.voice}</p>}
                {dossier.rules.length > 0 && (
                  <ul className="dossier-rules">
                    {dossier.rules.map(rule => <li key={rule}>{rule}</li>)}
                  </ul>
                )}
              </div>
            </details>
          )}
          {visibleDossierTerms.length > 0 && (
            <div className="terms-card">
              {visibleDossierTerms.map(t => (
                <div className="term-agreed term-dossier" key={t.source}>
                  <span className="term-agreed-source">{t.source}</span>
                  <TermTargetInput id={`dossier:${t.source}`} sourceTerm={t.source} value={t.target}
                    onCommit={next => onPinDossierTerm(t.source, next)} className="term-target agreed" />
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {!dossier && !dossierBusy && !visibleConflicts.length && !visibleContradictions.length && !visiblePinned.length && (
        <p className="terms-note muted">
          {needle
            ? `No term matches “${filter.trim()}”.`
            : "No dossier yet. It is generated automatically when translation starts, or via Rebuild book dossier in the menu."}
        </p>
      )}
      </div>

      <div className="terms-rail-foot">
        <p className="muted">Edit any dossier term to pin it, or select a word in the source text.</p>
      </div>
    </div>
  );
}

function TermTargetInput({ id, sourceTerm, value, onCommit, className }: {
  id: string; sourceTerm: string; value: string; onCommit: (targetTerm: string) => void; className: string;
}) {
  const [draft, setDraft] = useState(value);
  const committedRef = useRef(value);
  const abandonRef = useRef(false);
  useEffect(() => { setDraft(value); committedRef.current = value; }, [id, value]);

  const commit = () => {
    if (abandonRef.current) { abandonRef.current = false; return setDraft(committedRef.current); }
    const next = draft.trim();
    if (!next || next === committedRef.current) return setDraft(committedRef.current);
    committedRef.current = next;
    onCommit(next);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); e.currentTarget.blur(); }
    else if (e.key === "Escape") { abandonRef.current = true; setDraft(committedRef.current); e.currentTarget.blur(); }
  };
  return <input className={className} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={onKeyDown} aria-label={`Translation for ${sourceTerm}`} />;
}
