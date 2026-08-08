import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { BookEntityAnalysisRecord, GlossaryEntry, TermStatus } from "../app/types";
import { termStatus, type GlossaryConflict, type TermContradiction } from "../services/glossary";

export type TermRowKind = "conflict" | "proposed" | "confirmed";

export interface TermRow {
  entry: GlossaryEntry;
  kind: TermRowKind;
  conflict?: GlossaryConflict;
}

interface TermsPanelProps {
  terms: GlossaryEntry[];
  conflicts: GlossaryConflict[];
  contradictions: TermContradiction[];
  scan: BookEntityAnalysisRecord | null;
  scanBusy: boolean;
  /** Narrows the visible rows; counts still describe the whole list. */
  filter?: string;
  fixingTerm?: string;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onSetStatus: (entry: GlossaryEntry, status: TermStatus) => void;
  onFixConflict: (conflict: GlossaryConflict) => void;
  onUseAlternate: (entry: GlossaryEntry) => void;
  onScan: () => void;
}

/**
 * The single surface for translation terminology. Everything the reader might
 * act on — a term the last translation ignored, a term the scan proposed, a
 * term already agreed — is one row in one list, ordered by how much it wants
 * attention. Edits persist as they are made; there is nothing to save.
 */
export function TermsPanel({
  terms,
  conflicts,
  contradictions,
  scan,
  scanBusy,
  filter = "",
  fixingTerm,
  onRetarget,
  onSetStatus,
  onFixConflict,
  onUseAlternate,
  onScan,
}: TermsPanelProps) {
  const [showDismissed, setShowDismissed] = useState(false);

  const allRows = buildTermRows(terms, conflicts);
  // Counts and badges come from the full list: a filter narrows what you are
  // looking at, it does not make the conflicts behind it go away.
  const needle = filter.trim().toLowerCase();
  const rows = needle ? allRows.filter((row) => matchesTerm(row.entry, needle)) : allRows;
  const dismissed = terms
    .filter((entry) => termStatus(entry) === "dismissed")
    .filter((entry) => !needle || matchesTerm(entry, needle));
  // Only a conflict is a problem. Proposals already steer translation, so
  // leaving one unreviewed is a valid way to skip it, not an outstanding task.
  const conflictCount = allRows.filter((row) => row.kind === "conflict").length + contradictions.length;
  const unreviewedCount = allRows.filter((row) => termStatus(row.entry) === "proposed").length;

  return (
    <details className="reader-glossary-panel" open>
      <summary>
        Terms
        {conflictCount ? (
          <span
            className="term-badge"
            title={`${conflictCount} term${conflictCount === 1 ? "" : "s"} needing attention`}
          >
            {conflictCount}
          </span>
        ) : null}
      </summary>
      <div className="reader-glossary-content">
        <div className="terms-toolbar">
          <span className="muted">
            {scanBusy
              ? "Scanning chapter…"
              : [
                  needle
                    ? `${rows.length} of ${allRows.length} terms`
                    : `${allRows.length} term${allRows.length === 1 ? "" : "s"}`,
                  unreviewedCount ? `${unreviewedCount} unreviewed` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </span>
          <button className="button ghost compact" type="button" onClick={onScan} disabled={scanBusy}>
            {scanBusy ? "Scanning…" : "Rescan chapter"}
          </button>
        </div>

        {scan?.lastError ? <p className="muted">{scan.lastError}</p> : null}

        {/* Terms that disagree with each other. No retranslation can settle
            these — which spelling is right is the reader's call. */}
        {contradictions
          .filter(
            (contradiction) =>
              !needle ||
              contradiction.word.includes(needle) ||
              contradiction.entries.some((entry) => matchesTerm(entry, needle)),
          )
          .map((contradiction) => (
            <div className="term-contradiction" key={contradiction.word}>
              <span className="muted">
                <strong>{contradiction.word}</strong> is spelled differently across terms
              </span>
              {contradiction.entries.map((entry) => (
                <span className="term-contradiction-entry" key={entry.id}>
                  {entry.sourceTerm} → {entry.targetTerm}
                </span>
              ))}
            </div>
          ))}

        {rows.length ? (
          <div className="terms-list">
            {rows.map((row) => (
              <TermRowView
                key={row.entry.id}
                row={row}
                fixing={fixingTerm === row.entry.sourceTerm}
                onRetarget={onRetarget}
                onSetStatus={onSetStatus}
                onFixConflict={onFixConflict}
                onUseAlternate={onUseAlternate}
              />
            ))}
          </div>
        ) : needle ? (
          <p className="muted">No term matches “{filter.trim()}”.</p>
        ) : (
          <p className="muted">
            No terms yet. They are collected when you translate a chapter; you can also select a name in the text to pin its translation.
          </p>
        )}

        {dismissed.length ? (
          <div className="terms-dismissed">
            <button
              className="link-button"
              type="button"
              onClick={() => setShowDismissed((current) => !current)}
            >
              {showDismissed ? "Hide" : "Show"} {dismissed.length} dismissed
            </button>
            {showDismissed
              ? dismissed.map((entry) => (
                  <div className="term-row dismissed" key={entry.id}>
                    <span className="term-source">{entry.sourceTerm}</span>
                    <span className="term-target-static muted">{entry.targetTerm}</span>
                    <button
                      className="term-action"
                      type="button"
                      title="Restore"
                      onClick={() => onSetStatus(entry, "confirmed")}
                    >
                      ↺
                    </button>
                  </div>
                ))
              : null}
          </div>
        ) : null}
      </div>
    </details>
  );
}

interface TermRowViewProps {
  row: TermRow;
  fixing: boolean;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onSetStatus: (entry: GlossaryEntry, status: TermStatus) => void;
  onFixConflict: (conflict: GlossaryConflict) => void;
  onUseAlternate: (entry: GlossaryEntry) => void;
}

function TermRowView({
  row,
  fixing,
  onRetarget,
  onSetStatus,
  onFixConflict,
  onUseAlternate,
}: TermRowViewProps) {
  const { entry, kind, conflict } = row;
  const [draft, setDraft] = useState(entry.targetTerm);
  // What is already stored, so Enter and the blur that follows cannot write
  // twice and a no-op blur cannot fire a redundant save.
  const committedRef = useRef(entry.targetTerm);
  // Escape queues a state update but blur fires first and would otherwise
  // commit the abandoned draft, turning "cancel" into "save".
  const abandonRef = useRef(false);

  useEffect(() => {
    setDraft(entry.targetTerm);
    committedRef.current = entry.targetTerm;
  }, [entry.id, entry.targetTerm]);

  const commit = (): void => {
    if (abandonRef.current) {
      abandonRef.current = false;
      setDraft(committedRef.current);
      return;
    }

    const next = draft.trim();
    if (!next || next === committedRef.current) {
      setDraft(committedRef.current);
      return;
    }
    committedRef.current = next;
    onRetarget(entry, next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      // Commit explicitly: blur() does not reliably reach React's onBlur.
      commit();
      event.currentTarget.blur();
    }
    if (event.key === "Escape") {
      abandonRef.current = true;
      setDraft(committedRef.current);
      event.currentTarget.blur();
    }
  };

  return (
    <div className="term-row" data-kind={kind}>
      <span className="term-source" title={entry.note}>
        {entry.sourceTerm}
        {/* An established rendering looked up rather than guessed by the model. */}
        {entry.origin === "wikidata" ? (
          <span
            className="term-origin"
            title={entry.note ? `Wikidata — ${entry.note}` : "Translation from Wikidata"}
          >
            W
          </span>
        ) : null}
      </span>
      <input
        className="term-target"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={handleKeyDown}
        aria-label={`Translation for ${entry.sourceTerm}`}
      />
      <div className="term-actions">
        {/* Follows the term's own status, not the row kind: a proposal that is
            also in conflict still needs a way to be accepted. */}
        {termStatus(entry) === "proposed" ? (
          <button
            className="term-action"
            type="button"
            title="Confirm"
            onClick={() => onSetStatus(entry, "confirmed")}
          >
            ✓
          </button>
        ) : null}
        <button
          className="term-action"
          type="button"
          title="Dismiss"
          onClick={() => onSetStatus(entry, "dismissed")}
        >
          ✕
        </button>
      </div>

      {/* Shown, not counted as a problem: the two sources disagree often and
          usually harmlessly, but when they name different people this is the
          only place that shows it. */}
      {entry.alternateTargetTerm ? (
        <div className="term-alternate">
          <span className="muted">or {entry.alternateTargetTerm}</span>
          <button className="link-button" type="button" onClick={() => onUseAlternate(entry)}>
            use
          </button>
        </div>
      ) : null}

      {conflict ? (
        <div className="term-conflict">
          <span className="muted">
            {conflict.mismatchedCount} block{conflict.mismatchedCount === 1 ? "" : "s"} used{" "}
            {conflict.observedTerms.length ? conflict.observedTerms.join("、") : "something else"}
          </span>
          <button
            className="button ghost compact"
            type="button"
            onClick={() => onFixConflict(conflict)}
            disabled={fixing}
          >
            {fixing ? "Fixing…" : "Fix"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Matches either side of a term, and its other forms — searching "Breuer"
 * should find the entry filed under "Josef Breuer", and 布罗伊尔 should find it
 * from the translation you saw on the page.
 */
function matchesTerm(entry: GlossaryEntry, needle: string): boolean {
  return [entry.sourceTerm, entry.targetTerm, entry.alternateTargetTerm ?? "", ...(entry.aliases ?? [])].some(
    (value) => value.toLowerCase().includes(needle),
  );
}

/** Conflicts first, then unreviewed proposals by prominence, then settled terms. */
export function buildTermRows(terms: GlossaryEntry[], conflicts: GlossaryConflict[]): TermRow[] {
  const conflictBySource = new Map(conflicts.map((conflict) => [conflict.sourceTerm, conflict]));

  const rows = terms
    .filter((entry) => termStatus(entry) !== "dismissed")
    .map<TermRow>((entry) => {
      const conflict = conflictBySource.get(entry.sourceTerm);
      if (conflict) {
        return { entry, kind: "conflict", conflict };
      }
      return { entry, kind: termStatus(entry) === "proposed" ? "proposed" : "confirmed" };
    });

  const rank: Record<TermRowKind, number> = { conflict: 0, proposed: 1, confirmed: 2 };
  return rows.sort((left, right) => {
    if (rank[left.kind] !== rank[right.kind]) {
      return rank[left.kind] - rank[right.kind];
    }
    if (left.kind === "conflict" && right.kind === "conflict") {
      return (right.conflict?.mismatchedCount ?? 0) - (left.conflict?.mismatchedCount ?? 0);
    }
    return left.entry.sourceTerm.localeCompare(right.entry.sourceTerm);
  });
}
