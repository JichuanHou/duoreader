import { memo, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { NormalizedBlock, ReadingMode, TranslationSegmentRecord } from "../app/types";
import { annotateSourceHtmlWithSentences, buildTranslatedHtmlWithSentences } from "../services/utils";

export interface ActivatedLink {
  href: string;
  text: string;
  block: NormalizedBlock;
  at: { x: number; y: number };
}

export interface ReviewNote {
  suggestions: string[];
  changed: boolean;
  previousText?: string;
}

interface ReaderBlockProps {
  block: NormalizedBlock;
  chapterScopeId: string;
  bodyClassName?: string;
  bodyDir?: string;
  bodyLang?: string;
  translation?: TranslationSegmentRecord;
  translating?: boolean;
  readingMode?: ReadingMode;
  peekActive?: boolean;
  activeSentenceId?: string;
  onSentenceEnter?: (sentenceId: string) => void;
  onSentenceLeave?: () => void;
  onLinkActivate?: (link: ActivatedLink) => void;
  onRetryBlock?: (blockId: string) => void;
  reviewing?: boolean;
  reviewBusy?: boolean;
  reviewNote?: ReviewNote;
  onReviewBlock?: (blockId: string) => void;
  onDismissReview?: (blockId: string) => void;
  onRevertReview?: (blockId: string) => void;
}

const sourceMarkup = new WeakMap<NormalizedBlock, { __html: string }>();
const targetMarkup = new WeakMap<TranslationSegmentRecord, { __html: string }>();

function getSourceMarkup(block: NormalizedBlock) {
  let markup = sourceMarkup.get(block);
  if (!markup) {
    markup = { __html: annotateSourceHtmlWithSentences(block.sourceHtml, block.sentenceIds) };
    sourceMarkup.set(block, markup);
  }
  return markup;
}

function getTargetMarkup(block: NormalizedBlock, translation?: TranslationSegmentRecord) {
  if (!block.translatable) return { __html: block.sourceHtml };
  if (!translation) {
    return {
      __html: buildTranslatedHtmlWithSentences({
        sourceHtml: block.sourceHtml, sourceText: block.sourceText, tagName: block.tagName,
        blockKind: block.kind, translatedText: "", sentenceIds: block.sentenceIds,
      }),
    };
  }
  let markup = targetMarkup.get(translation);
  if (!markup) {
    markup = {
      __html: buildTranslatedHtmlWithSentences({
        sourceHtml: block.sourceHtml, sourceText: block.sourceText, tagName: block.tagName,
        blockKind: block.kind, translatedText: translation.translatedText, sentenceIds: block.sentenceIds,
      }),
    };
    targetMarkup.set(translation, markup);
  }
  return markup;
}

export const ReaderBlock = memo(function ReaderBlock({
  block, chapterScopeId, bodyClassName, bodyDir, bodyLang, translation,
  translating = false, readingMode = "bilingual", peekActive = false,
  activeSentenceId, onSentenceEnter, onSentenceLeave,
  onLinkActivate, onRetryBlock, reviewing = false, reviewBusy = false,
  reviewNote, onReviewBlock, onDismissReview, onRevertReview,
}: ReaderBlockProps) {
  const [failureDismissed, setFailureDismissed] = useState(false);
  const [companionOpen, setCompanionOpen] = useState(false);
  const hadTranslationRef = useRef(!!translation?.translatedText);
  const [justTranslated, setJustTranslated] = useState(false);
  const rowRef = useRef<HTMLElement>(null);
  const [hovered, setHovered] = useState<string>();

  useLayoutEffect(() => {
    const hasNow = !!translation?.translatedText;
    if (hasNow && !hadTranslationRef.current) setJustTranslated(true);
    hadTranslationRef.current = hasNow;
  }, [translation?.translatedText]);
  const active = activeSentenceId ?? hovered;
  const singlePane = readingMode === "source-focus" || readingMode === "target-focus";
  const showSource = readingMode !== "target-focus" || companionOpen || peekActive;
  const showTarget = readingMode !== "source-focus" || companionOpen || peekActive;
  const source = showSource ? getSourceMarkup(block) : undefined;
  const target = useMemo(() => (showTarget ? getTargetMarkup(block, translation) : undefined), [block, translation, showTarget]);

  useLayoutEffect(() => {
    if (!active || !rowRef.current) return;
    const spans = Array.from(rowRef.current.querySelectorAll<HTMLElement>(".sentence-token[data-sentence-id]"))
      .filter(span => span.dataset.sentenceId === active);
    for (const span of spans) span.classList.add("active");
    return () => { for (const span of spans) span.classList.remove("active"); };
  }, [active, source, target]);

  const failed = translation?.status === "failed" && !failureDismissed;
  const missing = block.translatable && !translation?.translatedText && translation?.status !== "failed";
  const canReview = !!onReviewBlock && !!translation?.translatedText.trim() && !reviewNote;

  const handleMouseOver = (e: MouseEvent<HTMLElement>) => {
    const id = (e.target as HTMLElement).closest<HTMLElement>("[data-sentence-id]")?.dataset.sentenceId;
    if (id) { setHovered(id); onSentenceEnter?.(id); }
  };

  const handleClick = (e: MouseEvent<HTMLElement>) => {
    const targetEl = e.target as HTMLElement;
    const anchor = targetEl.closest<HTMLAnchorElement>("a[href]");
    const href = anchor?.getAttribute("href")?.trim();
    if (anchor && onLinkActivate && href && !/^[a-z]+:/i.test(href)) {
      e.preventDefault();
      const box = anchor.getBoundingClientRect();
      onLinkActivate({ href, text: anchor.textContent ?? "", block, at: { x: box.left, y: box.bottom + 6 } });
      return;
    }
    if ((readingMode === "source-focus" || readingMode === "target-focus") && block.translatable && !targetEl.closest("button, a, input") && !window.getSelection()?.toString().trim()) {
      setCompanionOpen(open => !open);
    }
  };

  const paneProps = {
    "data-chapter-scope": chapterScopeId, dir: bodyDir, lang: bodyLang,
    onMouseOver: handleMouseOver, onClick: handleClick,
    onMouseLeave: () => { setHovered(undefined); onSentenceLeave?.(); },
  };
  const content = (markup: { __html: string }, extraClass = "") => (
    <div className={`reader-block-html ${bodyClassName ?? ""} ${extraClass}`.trim()} dir={bodyDir} lang={bodyLang} dangerouslySetInnerHTML={markup} />
  );
  const rowClass = [
    "reader-row",
    readingMode !== "bilingual" ? `mode-${readingMode}` : "",
    singlePane && (companionOpen || peekActive) ? "companion-open" : "",
  ].filter(Boolean).join(" ");

  return (
    <article ref={rowRef} className={rowClass} data-block-kind={block.kind} data-block-id={block.blockId}>
      {source && <section className="reader-cell source-pane chapter-scope" {...paneProps}>{content(source)}</section>}
      {target && (
        <section className="reader-cell target-pane chapter-scope" {...paneProps} data-indented={block.indented ? "true" : undefined}>
          {failed ? (
            <div className="reader-block-failure">
              <div className="kicker reader-block-failure-kicker">Block failed</div>
              <p>{translation?.error ?? "Translation failed."}</p>
              <div className="reader-block-failure-actions">
                <button className="button compact" type="button" onClick={() => onRetryBlock?.(block.blockId)} disabled={!onRetryBlock}>
                  Retry this block
                </button>
                <button className="button ghost compact" type="button" onClick={() => setFailureDismissed(true)}>
                  Show source only
                </button>
              </div>
            </div>
          ) : translation?.status === "failed" ? null : missing ? (
            <div className="reader-block-pending">
              <span className="reader-block-pending-rule" aria-hidden="true" />
              <span className="kicker muted">{translating ? "Translating this block" : "Not translated yet"}</span>
            </div>
          ) : (
            <>
              {content(target, block.translatable && justTranslated ? "reader-translation-reveal" : "")}
              {canReview && (
                <div className={`reader-block-review-slot${reviewing ? " reading" : ""}`}>
                  <button className="button ghost compact" type="button" onClick={() => onReviewBlock?.(block.blockId)}
                    disabled={reviewBusy} title="Read this line back against the source">
                    {reviewing ? "Reading…" : "Review line"}
                  </button>
                </div>
              )}
              {reviewNote && (
                <div className="reader-block-review-note">
                  <div className="kicker muted">{reviewing ? "Reading…" : reviewNote.changed ? "Revised" : "Left as it was"}</div>
                  {reviewNote.suggestions.length
                    ? <ul>{reviewNote.suggestions.map(s => <li key={s}>{s}</li>)}</ul>
                    : <p>Nothing to change against the source.</p>}
                  <div className="reader-block-review-actions">
                    {reviewNote.previousText && (
                      <button className="button secondary compact" type="button" onClick={() => onRevertReview?.(block.blockId)}
                        disabled={reviewBusy} title="Put the line back as it was before this review">
                        Revert
                      </button>
                    )}
                    <button className="button ghost compact" type="button" onClick={() => onReviewBlock?.(block.blockId)} disabled={reviewBusy}>
                      Review again
                    </button>
                    <button className="button ghost compact" type="button" onClick={() => onDismissReview?.(block.blockId)} disabled={reviewing}
                      title={reviewNote.previousText ? "Close this note and leave the revision in place" : "Close this note"}>
                      {reviewNote.previousText ? "Keep" : "Close"}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </article>
  );
});
