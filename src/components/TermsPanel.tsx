import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { BookEntityAnalysisRecord, GlossaryEntry, TermStatus } from "../app/types";
import { termStatus, type GlossaryConflict, type TermContradiction } from "../services/glossary";
import { Icon } from "./Icon";
import { SegmentedControl } from "./SegmentedControl";

type TermSegment = "needs" | "proposed" | "all";
const AGREED_VISIBLE = 6;

interface TermsPanelProps {
  terms: GlossaryEntry[];
  conflicts: GlossaryConflict[];
  contradictions: TermContradiction[];
  scan: BookEntityAnalysisRecord | null;
  scanBusy: boolean;
  fixingTerm?: string;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onSetStatus: (entry: GlossaryEntry, status: TermStatus) => void;
  onFixConflict: (conflict: GlossaryConflict) => void;
  onUseAlternate: (entry: GlossaryEntry) => void;
  onResolveContradiction: (contradiction: TermContradiction, targetTerm: string) => void;
  onScan: () => void;
}

export function TermsPanel({
  terms, conflicts, contradictions, scan, scanBusy, fixingTerm,
  onRetarget, onSetStatus, onFixConflict, onUseAlternate, onResolveContradiction, onScan,
}: TermsPanelProps) {
  const [filter, setFilter] = useState("");
  const [segment, setSegment] = useState<TermSegment>("all");
  const [showAllAgreed, setShowAllAgreed] = useState(false);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});

  const conflictBySource = new Map(conflicts.map(c => [c.sourceTerm, c]));
  const active = terms.filter(e => termStatus(e) !== "dismissed");
  const conflictRows = active
    .map(entry => ({ entry, conflict: conflictBySource.get(entry.sourceTerm) }))
    .filter((r): r is { entry: GlossaryEntry; conflict: GlossaryConflict } => !!r.conflict && !ignored.includes(r.entry.id))
    .sort((a, b) => b.conflict.mismatchedCount - a.conflict.mismatchedCount);
  const nonConflict = active.filter(e => !conflictBySource.has(e.sourceTerm))
    .sort((a, b) => a.sourceTerm.localeCompare(b.sourceTerm));
  const proposedRows = nonConflict.filter(e => termStatus(e) === "proposed");
  const agreedRows = nonConflict.filter(e => termStatus(e) !== "proposed");
  const dismissed = terms.filter(e => termStatus(e) === "dismissed");
  const liveContradictions = contradictions.filter(item => !ignored.includes(`contradiction:${item.word}`));

  const needle = filter.trim().toLowerCase();
  const matches = (e: GlossaryEntry) => !needle || [e.sourceTerm, e.targetTerm, e.alternateTargetTerm ?? "", ...(e.aliases ?? [])].some(v => v.toLowerCase().includes(needle));
  const needsCount = conflictRows.length + liveContradictions.length;
  const visibleConflicts = conflictRows.filter(r => matches(r.entry));
  const visibleContradictions = liveContradictions.filter(item => !needle || item.word.includes(needle) || item.entries.some(matches));
  const visibleProposed = proposedRows.filter(matches);
  const visibleAgreed = agreedRows.filter(matches);
  const visibleDismissed = dismissed.filter(matches);

  const showNeeds = segment === "all" || segment === "needs";
  const showProposed = segment === "all" || segment === "proposed";
  const showAgreed = segment === "all";
  const foldedAgreed = Math.max(0, visibleAgreed.length - AGREED_VISIBLE);
  const nothingVisible =
    (!showNeeds || (!visibleConflicts.length && !visibleContradictions.length)) &&
    (!showProposed || !visibleProposed.length) &&
    (!showAgreed || !visibleAgreed.length);

  const sectionHead = (label: string, count: number, accent = false) => (
    <div className={accent ? "terms-section-head accent" : "terms-section-head"}>
      <h6>{label}</h6><span className="rule" /><span className="fig terms-section-count">{String(count).padStart(2, "0")}</span>
    </div>
  );

  const statusBtn = (label: "Confirm" | "Dismiss" | "Restore", entry: GlossaryEntry, size = 13) => (
    <button
      className={label === "Confirm" ? "icon-button term-icon confirm" : "icon-button term-icon"}
      type="button" title={label} aria-label={`${label} ${entry.sourceTerm}`}
      onClick={() => onSetStatus(entry, label === "Dismiss" ? "dismissed" : "confirmed")}
    >
      <Icon name={label === "Dismiss" ? "x" : "check"} size={size} strokeWidth={2} />
    </button>
  );

  return (
    <div className="terms-rail-inner">
      <div className="terms-rail-head">
        <div className="terms-rail-title"><h4>Terms</h4><span className="fig muted">{terms.length} in this chapter</span></div>
        <div className="search-field">
          <Icon name="search" size={14} />
          <input className="input" type="search" value={filter} placeholder="Search terms" aria-label="Search terms"
            onChange={e => setFilter(e.target.value)} onKeyDown={e => { if (e.key === "Escape") setFilter(""); }} />
        </div>
        <SegmentedControl<TermSegment>
          label="Filter terms" name="term-segment" className="seg terms-seg" value={segment} onChange={setSegment}
          options={[
            { value: "needs", label: "Needs call", count: needsCount },
            { value: "proposed", label: "Proposed", count: proposedRows.length },
            { value: "all", label: "All" },
          ]}
        />
      </div>
      {scanBusy && <p className="terms-note muted">Scanning chapter…</p>}
      {scan?.lastError && <p className="terms-note muted">{scan.lastError}</p>}
      {showNeeds && (visibleConflicts.length > 0 || visibleContradictions.length > 0) && (
        <section className="terms-section">
          {sectionHead("Needs your call", needsCount, true)}
          {visibleConflicts.map(({ entry, conflict }) => {
            const fixing = fixingTerm === entry.sourceTerm;
            return (
              <div className="term-call" key={entry.id}>
                <div className="term-call-head"><span className="term-call-source">{entry.sourceTerm}</span><span className="term-call-kind">Conflict</span></div>
                <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target underline" />
                <p className="term-call-note">
                  {conflict.mismatchedCount} block{conflict.mismatchedCount === 1 ? "" : "s"} in this chapter used{" "}
                  <span className="term-call-observed">{conflict.observedTerms.length ? conflict.observedTerms.join("、") : "something else"}</span> instead.
                </p>
                <div className="term-call-actions">
                  <button className="button compact" type="button" onClick={() => onFixConflict(conflict)} disabled={fixing}>
                    {fixing ? "Retranslating…" : `Retranslate ${conflict.mismatchedCount} block${conflict.mismatchedCount === 1 ? "" : "s"}`}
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
                    Apply to {item.entries.length === 2 ? "both" : `all ${item.entries.length}`} terms
                  </button>
                  <button className="button ghost compact" type="button" onClick={() => setIgnored(cur => [...cur, id])}>Ignore</button>
                </div>
              </div>
            );
          })}
        </section>
      )}
      {showProposed && visibleProposed.length > 0 && (
        <section className="terms-section">
          {sectionHead("Proposed by scan", proposedRows.length)}
          {visibleProposed.map(entry => (
            <div className="term-proposed" key={entry.id}>
              <span className="term-proposed-source" title={entry.note}>
                {entry.sourceTerm}
                {entry.origin === "wikidata" && <span className="term-origin" title={entry.note ? `Wikidata — ${entry.note}` : "Translation from Wikidata"}>W</span>}
              </span>
              <div className="term-proposed-actions">{statusBtn("Confirm", entry)}{statusBtn("Dismiss", entry)}</div>
              <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target cjk" />
              {entry.alternateTargetTerm && (
                <div className="term-alternate">
                  <span className="muted">or {entry.alternateTargetTerm}</span>
                  <button className="link-button" type="button" onClick={() => onUseAlternate(entry)}>use</button>
                </div>
              )}
            </div>
          ))}
        </section>
      )}
      {showAgreed && visibleAgreed.length > 0 && (
        <section className="terms-section">
          {sectionHead("Agreed", agreedRows.length)}
          {(showAllAgreed ? visibleAgreed : visibleAgreed.slice(0, AGREED_VISIBLE)).map(entry => (
            <div className="term-agreed" key={entry.id}>
              <span className="term-agreed-source" title={entry.note}>{entry.sourceTerm}</span>
              <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target agreed" />
              {statusBtn("Dismiss", entry, 12)}
            </div>
          ))}
          {showAllAgreed && visibleDismissed.map(entry => (
            <div className="term-agreed dismissed" key={entry.id}>
              <span className="term-agreed-source">{entry.sourceTerm}</span>
              <span className="term-agreed-target">{entry.targetTerm}</span>
              {statusBtn("Restore", entry)}
            </div>
          ))}
          {(foldedAgreed > 0 || visibleDismissed.length > 0) && (
            <button className="button ghost terms-more" type="button" onClick={() => setShowAllAgreed(cur => !cur)}>
              {showAllAgreed ? "Show fewer" : [foldedAgreed ? `Show ${foldedAgreed} more` : "", visibleDismissed.length ? `${visibleDismissed.length} dismissed` : ""].filter(Boolean).join(" · ")}
            </button>
          )}
        </section>
      )}
      {nothingVisible && (
        <p className="terms-note muted">
          {needle ? `No term matches “${filter.trim()}”.` : segment === "all"
            ? "No terms yet. They are collected when you translate a chapter; you can also select a name in the text to pin its translation."
            : "Nothing in this group."}
        </p>
      )}
      <div className="terms-rail-foot">
        <p className="muted">Select any name in the source column to pin its translation.</p>
        <button className="button secondary compact" type="button" onClick={onScan} disabled={scanBusy}>
          {scanBusy ? "Scanning…" : "Rescan this chapter"}
        </button>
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
