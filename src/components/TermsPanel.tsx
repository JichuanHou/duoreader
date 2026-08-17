import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { BookEntityAnalysisRecord, GlossaryEntry, TermStatus } from "../app/types";
import { termStatus, type GlossaryConflict, type TermContradiction } from "../services/glossary";
import { Icon } from "./Icon";

export type TermRowKind = "conflict" | "proposed" | "confirmed";

export interface TermRow {
  entry: GlossaryEntry;
  kind: TermRowKind;
  conflict?: GlossaryConflict;
}

type TermSegment = "needs" | "proposed" | "all";

/** How many agreed terms stand before the rest fold behind one button. */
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

/**
 * The single surface for translation terminology, ordered by what each term
 * asks of the reader: a decision only they can make, then a guess they may
 * wave through, then what is already settled. Edits persist as they are made;
 * there is nothing to save.
 */
export function TermsPanel({
  terms,
  conflicts,
  contradictions,
  scan,
  scanBusy,
  fixingTerm,
  onRetarget,
  onSetStatus,
  onFixConflict,
  onUseAlternate,
  onResolveContradiction,
  onScan,
}: TermsPanelProps) {
  const [filter, setFilter] = useState("");
  const [segment, setSegment] = useState<TermSegment>("all");
  const [showAllAgreed, setShowAllAgreed] = useState(false);
  // Ignoring a conflict is a judgement about this reading, not about the term,
  // so it is not written down — it only quiets the rail until the next visit.
  const [ignored, setIgnored] = useState<string[]>([]);

  const allRows = buildTermRows(terms, conflicts);
  const needle = filter.trim().toLowerCase();
  const matches = (entry: GlossaryEntry): boolean => !needle || matchesTerm(entry, needle);

  const conflictRows = allRows.filter((row) => row.kind === "conflict" && !ignored.includes(row.entry.id));
  const liveContradictions = contradictions.filter((item) => !ignored.includes(contradictionId(item)));
  const proposedRows = allRows.filter((row) => row.kind === "proposed");
  const agreedRows = allRows.filter((row) => row.kind === "confirmed");
  const dismissed = terms.filter((entry) => termStatus(entry) === "dismissed");

  // Counts describe the whole list: a filter narrows what you are looking at,
  // it does not make the conflicts behind it go away.
  const needsCount = conflictRows.length + liveContradictions.length;
  const proposedCount = proposedRows.length;

  const visibleConflicts = conflictRows.filter((row) => matches(row.entry));
  const visibleContradictions = liveContradictions.filter(
    (item) => !needle || item.word.includes(needle) || item.entries.some((entry) => matchesTerm(entry, needle)),
  );
  const visibleProposed = proposedRows.filter((row) => matches(row.entry));
  const visibleAgreed = agreedRows.filter((row) => matches(row.entry));
  const visibleDismissed = dismissed.filter(matches);

  const showNeeds = segment === "all" || segment === "needs";
  const showProposed = segment === "all" || segment === "proposed";
  const showAgreed = segment === "all";
  const foldedAgreed = Math.max(0, visibleAgreed.length - AGREED_VISIBLE);
  const nothingVisible =
    (!showNeeds || (!visibleConflicts.length && !visibleContradictions.length)) &&
    (!showProposed || !visibleProposed.length) &&
    (!showAgreed || !visibleAgreed.length);

  return (
    <div className="terms-rail-inner">
      <div className="terms-rail-head">
        <div className="terms-rail-title">
          <h4>Terms</h4>
          <span className="fig muted">
            {terms.length} in this chapter
          </span>
        </div>

        <div className="search-field">
          <Icon name="search" size={14} />
          <input
            className="input"
            type="search"
            value={filter}
            placeholder="Search terms"
            aria-label="Search terms"
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setFilter("");
              }
            }}
          />
        </div>

        <div className="seg terms-seg" role="group" aria-label="Filter terms">
          <SegmentOption
            segment="needs"
            current={segment}
            onSelect={setSegment}
            label="Needs call"
            count={needsCount}
          />
          <SegmentOption
            segment="proposed"
            current={segment}
            onSelect={setSegment}
            label="Proposed"
            count={proposedCount}
          />
          <SegmentOption segment="all" current={segment} onSelect={setSegment} label="All" />
        </div>
      </div>

      {scanBusy ? <p className="terms-note muted">Scanning chapter…</p> : null}
      {scan?.lastError ? <p className="terms-note muted">{scan.lastError}</p> : null}

      {showNeeds && (visibleConflicts.length || visibleContradictions.length) ? (
        <section className="terms-section">
          <SectionHeading label="Needs your call" count={needsCount} accent />

          {visibleConflicts.map((row) => (
            <ConflictBlock
              key={row.entry.id}
              row={row}
              fixing={fixingTerm === row.entry.sourceTerm}
              onRetarget={onRetarget}
              onFixConflict={onFixConflict}
              onIgnore={() => setIgnored((current) => [...current, row.entry.id])}
            />
          ))}

          {visibleContradictions.map((contradiction) => (
            <ContradictionBlock
              key={contradictionId(contradiction)}
              contradiction={contradiction}
              onResolve={onResolveContradiction}
              onIgnore={() =>
                setIgnored((current) => [...current, contradictionId(contradiction)])
              }
            />
          ))}
        </section>
      ) : null}

      {showProposed && visibleProposed.length ? (
        <section className="terms-section">
          <SectionHeading label="Proposed by scan" count={proposedCount} />
          {visibleProposed.map((row) => (
            <ProposedRow
              key={row.entry.id}
              entry={row.entry}
              onRetarget={onRetarget}
              onSetStatus={onSetStatus}
              onUseAlternate={onUseAlternate}
            />
          ))}
        </section>
      ) : null}

      {showAgreed && visibleAgreed.length ? (
        <section className="terms-section">
          <SectionHeading label="Agreed" count={agreedRows.length} />
          {(showAllAgreed ? visibleAgreed : visibleAgreed.slice(0, AGREED_VISIBLE)).map((row) => (
            <AgreedRow
              key={row.entry.id}
              entry={row.entry}
              onRetarget={onRetarget}
              onSetStatus={onSetStatus}
            />
          ))}

          {showAllAgreed
            ? visibleDismissed.map((entry) => (
                <div className="term-agreed dismissed" key={entry.id}>
                  <span className="term-agreed-source">{entry.sourceTerm}</span>
                  <span className="term-agreed-target">{entry.targetTerm}</span>
                  <button
                    className="icon-button term-icon"
                    type="button"
                    title="Restore"
                    aria-label={`Restore ${entry.sourceTerm}`}
                    onClick={() => onSetStatus(entry, "confirmed")}
                  >
                    <Icon name="check" size={13} strokeWidth={2} />
                  </button>
                </div>
              ))
            : null}

          {foldedAgreed || visibleDismissed.length ? (
            <button
              className="button ghost terms-more"
              type="button"
              onClick={() => setShowAllAgreed((current) => !current)}
            >
              {showAllAgreed
                ? "Show fewer"
                : [
                    foldedAgreed ? `Show ${foldedAgreed} more` : "",
                    visibleDismissed.length ? `${visibleDismissed.length} dismissed` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
            </button>
          ) : null}
        </section>
      ) : null}

      {nothingVisible ? (
        <p className="terms-note muted">
          {needle
            ? `No term matches “${filter.trim()}”.`
            : segment === "all"
              ? "No terms yet. They are collected when you translate a chapter; you can also select a name in the text to pin its translation."
              : "Nothing in this group."}
        </p>
      ) : null}

      <div className="terms-rail-foot">
        <p className="muted">Select any name in the source column to pin its translation.</p>
        <button className="button secondary compact" type="button" onClick={onScan} disabled={scanBusy}>
          {scanBusy ? "Scanning…" : "Rescan this chapter"}
        </button>
      </div>
    </div>
  );
}

function SegmentOption({
  segment,
  current,
  onSelect,
  label,
  count,
}: {
  segment: TermSegment;
  current: TermSegment;
  onSelect: (segment: TermSegment) => void;
  label: string;
  count?: number;
}) {
  return (
    <label className="seg-opt">
      <input
        type="radio"
        name="term-segment"
        checked={current === segment}
        onChange={() => onSelect(segment)}
      />
      {label}
      {count === undefined ? null : <span className="fig terms-seg-count">{count}</span>}
    </label>
  );
}

function SectionHeading({ label, count, accent = false }: { label: string; count: number; accent?: boolean }) {
  return (
    <div className={accent ? "terms-section-head accent" : "terms-section-head"}>
      <h6>{label}</h6>
      <span className="rule" />
      <span className="fig terms-section-count">{String(count).padStart(2, "0")}</span>
    </div>
  );
}

/** A term the last translation ignored — one retranslation away from settled. */
function ConflictBlock({
  row,
  fixing,
  onRetarget,
  onFixConflict,
  onIgnore,
}: {
  row: TermRow;
  fixing: boolean;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onFixConflict: (conflict: GlossaryConflict) => void;
  onIgnore: () => void;
}) {
  const { entry, conflict } = row;
  if (!conflict) {
    return null;
  }

  return (
    <div className="term-call">
      <div className="term-call-head">
        <span className="term-call-source">{entry.sourceTerm}</span>
        <span className="term-call-kind">Conflict</span>
      </div>

      <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target underline" />

      <p className="term-call-note">
        {conflict.mismatchedCount} block{conflict.mismatchedCount === 1 ? "" : "s"} in this chapter used{" "}
        <span className="term-call-observed">
          {conflict.observedTerms.length ? conflict.observedTerms.join("、") : "something else"}
        </span>{" "}
        instead.
      </p>

      <div className="term-call-actions">
        <button className="button compact" type="button" onClick={() => onFixConflict(conflict)} disabled={fixing}>
          {fixing
            ? "Retranslating…"
            : `Retranslate ${conflict.mismatchedCount} block${conflict.mismatchedCount === 1 ? "" : "s"}`}
        </button>
        <button className="button ghost compact" type="button" onClick={onIgnore}>
          Ignore
        </button>
      </div>
    </div>
  );
}

/**
 * Two terms spelling the same name differently. No retranslation settles this —
 * which spelling is right is an editorial call — so the renderings are offered
 * as a choice and applied to every term in the group.
 */
function ContradictionBlock({
  contradiction,
  onResolve,
  onIgnore,
}: {
  contradiction: TermContradiction;
  onResolve: (contradiction: TermContradiction, targetTerm: string) => void;
  onIgnore: () => void;
}) {
  const options = Array.from(new Set(contradiction.entries.map((entry) => entry.targetTerm)));
  const [choice, setChoice] = useState(options[0] ?? "");
  const groupName = `contradiction-${contradiction.word}`;

  return (
    <div className="term-call">
      <div className="term-call-head">
        <span className="term-call-source">{contradiction.word}</span>
        <span className="term-call-kind">Two spellings</span>
      </div>

      {options.map((option) => (
        <label className="radio term-call-option" key={option}>
          <input
            type="radio"
            name={groupName}
            checked={choice === option}
            onChange={() => setChoice(option)}
          />
          <span className="dot" />
          <span className="term-call-option-target">{option}</span>
          <span className="term-call-option-source">
            {contradiction.entries
              .filter((entry) => entry.targetTerm === option)
              .map((entry) => entry.sourceTerm)
              .join(", ")}
          </span>
        </label>
      ))}

      <div className="term-call-actions">
        <button
          className="button ghost compact"
          type="button"
          onClick={() => onResolve(contradiction, choice)}
          disabled={!choice}
        >
          Apply to {contradiction.entries.length === 2 ? "both" : `all ${contradiction.entries.length}`} terms
        </button>
        <button className="button ghost compact" type="button" onClick={onIgnore}>
          Ignore
        </button>
      </div>
    </div>
  );
}

/**
 * A guess from the scan. Confirm and dismiss are always drawn — hiding them
 * until hover put them out of reach of a trackpad and of touch entirely.
 */
function ProposedRow({
  entry,
  onRetarget,
  onSetStatus,
  onUseAlternate,
}: {
  entry: GlossaryEntry;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onSetStatus: (entry: GlossaryEntry, status: TermStatus) => void;
  onUseAlternate: (entry: GlossaryEntry) => void;
}) {
  return (
    <div className="term-proposed">
      <span className="term-proposed-source" title={entry.note}>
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

      <div className="term-proposed-actions">
        <button
          className="icon-button term-icon confirm"
          type="button"
          title="Confirm"
          aria-label={`Confirm ${entry.sourceTerm}`}
          onClick={() => onSetStatus(entry, "confirmed")}
        >
          <Icon name="check" size={13} strokeWidth={2} />
        </button>
        <button
          className="icon-button term-icon"
          type="button"
          title="Dismiss"
          aria-label={`Dismiss ${entry.sourceTerm}`}
          onClick={() => onSetStatus(entry, "dismissed")}
        >
          <Icon name="x" size={13} strokeWidth={2} />
        </button>
      </div>

      <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target cjk" />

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
    </div>
  );
}

/** Settled: nothing to decide, so the row carries no weight of its own. */
function AgreedRow({
  entry,
  onRetarget,
  onSetStatus,
}: {
  entry: GlossaryEntry;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  onSetStatus: (entry: GlossaryEntry, status: TermStatus) => void;
}) {
  return (
    <div className="term-agreed">
      <span className="term-agreed-source" title={entry.note}>
        {entry.sourceTerm}
      </span>
      <TermTargetInput entry={entry} onRetarget={onRetarget} className="term-target agreed" />
      <button
        className="icon-button term-icon"
        type="button"
        title="Dismiss"
        aria-label={`Dismiss ${entry.sourceTerm}`}
        onClick={() => onSetStatus(entry, "dismissed")}
      >
        <Icon name="x" size={12} strokeWidth={2} />
      </button>
    </div>
  );
}

/** Correcting a rendering in place is itself an act of confirming it. */
function TermTargetInput({
  entry,
  onRetarget,
  className,
}: {
  entry: GlossaryEntry;
  onRetarget: (entry: GlossaryEntry, targetTerm: string) => void;
  className: string;
}) {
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
    <input
      className={className}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={handleKeyDown}
      aria-label={`Translation for ${entry.sourceTerm}`}
    />
  );
}

function contradictionId(contradiction: TermContradiction): string {
  return `contradiction:${contradiction.word}`;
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
