import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { NormalizedBlock, TranslationSegmentRecord } from "../app/types";
import {
  annotateSourceHtmlWithSentences,
  buildTranslatedHtmlWithSentences,
} from "../services/utils";

interface ReaderBlockProps {
  block: NormalizedBlock;
  chapterScopeId: string;
  bodyClassName?: string;
  bodyDir?: string;
  bodyLang?: string;
  translation?: TranslationSegmentRecord;
  /** Whether a run is in flight, which is what makes a gap "pending". */
  translating?: boolean;
  activeSentenceId?: string;
  onSentenceEnter?: (sentenceId: string) => void;
  onSentenceLeave?: () => void;
  onLinkActivate?: (link: ActivatedLink) => void;
  onRetryBlock?: (blockId: string) => void;
  /** This line is being read again right now. */
  reviewing?: boolean;
  /** Some line is, so the others do not offer to start a second one. */
  reviewBusy?: boolean;
  reviewNote?: ReviewNote;
  onReviewBlock?: (blockId: string) => void;
  onDismissReview?: (blockId: string) => void;
  onRevertReview?: (blockId: string) => void;
}

/**
 * A link in the book's own text, as clicked. The block comes along because
 * which document a link sits in is what its href resolves against, and the
 * text because a note is told from a chapter link by what the link says.
 */
export interface ActivatedLink {
  href: string;
  text: string;
  block: NormalizedBlock;
  at: { x: number; y: number };
}

/** What a review of one line said. */
export interface ReviewNote {
  suggestions: string[];
  changed: boolean;
  /**
   * The line as it stood before the review rewrote it, so the reader can put
   * it back. Kept for the session only — a revision the reader leaves standing
   * is one they have accepted, and there is nothing to carry into the next.
   */
  previousText?: string;
}

// Imported blocks are immutable. Reuse their sentence markup when turning back a page.
const sourceMarkup = new WeakMap<NormalizedBlock, { __html: string }>();

function getSourceMarkup(block: NormalizedBlock) {
  let markup = sourceMarkup.get(block);
  if (!markup) {
    markup = { __html: annotateSourceHtmlWithSentences(block.sourceHtml, block.sentenceIds) };
    sourceMarkup.set(block, markup);
  }
  return markup;
}

export function ReaderBlock({
  block,
  chapterScopeId,
  bodyClassName,
  bodyDir,
  bodyLang,
  translation,
  translating = false,
  activeSentenceId,
  onSentenceEnter,
  onSentenceLeave,
  onLinkActivate,
  onRetryBlock,
  reviewing = false,
  reviewBusy = false,
  reviewNote,
  onReviewBlock,
  onDismissReview,
  onRevertReview,
}: ReaderBlockProps) {
  // Dismissing the failure note leaves the source in its place, so a block that
  // will not translate stops interrupting the column.
  const [failureDismissed, setFailureDismissed] = useState(false);
  const rowRef = useRef<HTMLElement>(null);
  const [hovered, setHovered] = useState<string>();
  const active = activeSentenceId ?? hovered;
  const source = getSourceMarkup(block);
  const target = useMemo(() => ({
    __html: getTranslatedHtml(block, translation),
  }), [block, translation]);

  // Highlight both panes without rebuilding their markup or disturbing the selection.
  useLayoutEffect(() => {
    if (!active || !rowRef.current) return;
    const spans = Array.from(rowRef.current.querySelectorAll<HTMLElement>(".sentence-token[data-sentence-id]"))
      .filter(span => span.dataset.sentenceId === active);
    for (const span of spans) span.classList.add("active");
    return () => { for (const span of spans) span.classList.remove("active"); };
  }, [active, source, target]);
  const failed = translation?.status === "failed" && !failureDismissed;
  const missing = block.translatable && !translation?.translatedText && translation?.status !== "failed";
  // Only a line that has a translation to read back, and only while a note
  // about the last reading is not already standing in that spot.
  const canReview = !!onReviewBlock && !!translation?.translatedText.trim() && !reviewNote;

  const handleMouseOver = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const sentenceNode = target.closest<HTMLElement>("[data-sentence-id]");
    if (sentenceNode?.dataset.sentenceId) {
      setHovered(sentenceNode.dataset.sentenceId);
      onSentenceEnter?.(sentenceNode.dataset.sentenceId);
    }
  };

  const handleClick = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const anchor = target.closest<HTMLAnchorElement>("a[href]");
    if (!anchor || !onLinkActivate) {
      return;
    }
    const href = anchor.getAttribute("href")?.trim();
    if (!href || /^[a-z]+:/i.test(href)) {
      return;
    }

    event.preventDefault();
    // Anchored under the mark rather than at the pointer, so a note opens in
    // the same place however the reader got to the link.
    const box = anchor.getBoundingClientRect();
    onLinkActivate({
      href,
      text: anchor.textContent ?? "",
      block,
      at: { x: box.left, y: box.bottom + 6 },
    });
  };

  const paneProps = {
    "data-chapter-scope": chapterScopeId, dir: bodyDir, lang: bodyLang,
    onMouseOver: handleMouseOver, onClick: handleClick,
    onMouseLeave: () => { setHovered(undefined); onSentenceLeave?.(); },
  };
  function content(markup: { __html: string }) {
    return (
      <div className={`reader-block-html ${bodyClassName ?? ""}`.trim()}
        dir={bodyDir} lang={bodyLang} dangerouslySetInnerHTML={markup} />
    );
  }

  return (
    <article ref={rowRef} className="reader-row" data-block-kind={block.kind} data-block-id={block.blockId}>
      <section className="reader-cell source-pane chapter-scope" {...paneProps}>
        {content(source)}
      </section>
      <section
        className="reader-cell target-pane chapter-scope"
        {...paneProps}
        /* The source opens this paragraph indented; the translation follows,
           at the width its own language indents by rather than the source's. */
        data-indented={block.indented ? "true" : undefined}
      >
        {failed ? (
          <div className="reader-block-failure">
            <div className="kicker reader-block-failure-kicker">Block failed</div>
            <p>{translation?.error ?? "Translation failed."}</p>
            <div className="reader-block-failure-actions">
              <button
                className="button compact"
                type="button"
                onClick={() => onRetryBlock?.(block.blockId)}
                disabled={!onRetryBlock}
              >
                Retry this block
              </button>
              <button className="button ghost compact" type="button" onClick={() => setFailureDismissed(true)}>
                Show source only
              </button>
            </div>
          </div>
        ) : translation?.status === "failed" ? null : missing ? (
          // Aligned where the text will land, so arriving translations do not
          // shove the rest of the chapter down the page.
          <div className="reader-block-pending">
            <span className="reader-block-pending-rule" aria-hidden="true" />
            <span className="kicker muted">
              {translating ? "Translating this block" : "Not translated yet"}
            </span>
          </div>
        ) : (
          <>
            {content(target)}
            {/* Held to the row's hover, so the column stays a page of prose
                until the reader has actually stopped on a line. */}
            {canReview ? (
              // The slot carries the fade, never the button. Hiding by opacity
              // on the button itself put it in a fight with .button:disabled,
              // whose own opacity is the more specific rule — so the moment any
              // line was under review, every other line's button faded up to
              // 45% instead of staying out of the way.
              <div className={`reader-block-review-slot${reviewing ? " reading" : ""}`}>
                <button
                  className="button ghost compact"
                  type="button"
                  onClick={() => onReviewBlock?.(block.blockId)}
                  disabled={reviewBusy}
                  title="Read this line back against the source"
                >
                  {reviewing ? "Reading…" : "Review line"}
                </button>
              </div>
            ) : null}
            {reviewNote ? (
              <div className="reader-block-review-note">
                <div className="kicker muted">
                  {reviewing ? "Reading…" : reviewNote.changed ? "Revised" : "Left as it was"}
                </div>
                {reviewNote.suggestions.length ? (
                  <ul>
                    {reviewNote.suggestions.map((suggestion) => (
                      <li key={suggestion}>{suggestion}</li>
                    ))}
                  </ul>
                ) : (
                  <p>Nothing to change against the source.</p>
                )}
                {/* The revision has already been applied by the time this is
                    read, so the note is a report and closing it settles
                    nothing on its own. That made "Dismiss" the wrong word
                    beside a change that stays: it reads as rejecting the
                    suggestion, which is what Revert does. The pair says which
                    is which — and where nothing changed there is nothing to
                    keep, so the closing button says only that. */}
                <div className="reader-block-review-actions">
                  {reviewNote.previousText ? (
                    <button
                      className="button secondary compact"
                      type="button"
                      onClick={() => onRevertReview?.(block.blockId)}
                      disabled={reviewBusy}
                      title="Put the line back as it was before this review"
                    >
                      Revert
                    </button>
                  ) : null}
                  <button
                    className="button ghost compact"
                    type="button"
                    onClick={() => onReviewBlock?.(block.blockId)}
                    disabled={reviewBusy}
                  >
                    Review again
                  </button>
                  <button
                    className="button ghost compact"
                    type="button"
                    onClick={() => onDismissReview?.(block.blockId)}
                    disabled={reviewing}
                    title={
                      reviewNote.previousText
                        ? "Close this note and leave the revision in place"
                        : "Close this note"
                    }
                  >
                    {reviewNote.previousText ? "Keep" : "Close"}
                  </button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </section>
    </article>
  );
}

function getTranslatedHtml(
  block: NormalizedBlock,
  translation: TranslationSegmentRecord | undefined,
): string {
  if (!block.translatable) {
    return block.sourceHtml;
  }

  return buildTranslatedHtmlWithSentences({
    sourceHtml: block.sourceHtml,
    sourceText: block.sourceText,
    tagName: block.tagName,
    blockKind: block.kind,
    translatedText: translation?.translatedText ?? "",
    sentenceIds: block.sentenceIds,
  });
}
