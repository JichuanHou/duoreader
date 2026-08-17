import { useState, type MouseEvent } from "react";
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
  onSentenceEnter: (sentenceId: string) => void;
  onSentenceLeave: () => void;
  onLinkActivate?: (href: string) => void;
  onRetryBlock?: (blockId: string) => void;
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
}: ReaderBlockProps) {
  // Dismissing the failure note leaves the source in its place, so a block that
  // will not translate stops interrupting the column.
  const [failureDismissed, setFailureDismissed] = useState(false);
  const sourceHtml = annotateSourceHtmlWithSentences(block.sourceHtml, block.sentenceIds, activeSentenceId);
  const translatedHtml = getTranslatedHtml(block, translation, activeSentenceId);
  const failed = translation?.status === "failed" && !failureDismissed;
  const missing = block.translatable && !translation?.translatedText && translation?.status !== "failed";

  const handleMouseOver = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const sentenceNode = target.closest<HTMLElement>("[data-sentence-id]");
    if (sentenceNode?.dataset.sentenceId) {
      onSentenceEnter(sentenceNode.dataset.sentenceId);
    }
  };

  const handleMouseLeave = () => {
    onSentenceLeave();
  };

  const handleClick = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const anchor = target.closest<HTMLAnchorElement>("a[href]");
    const href = anchor?.getAttribute("href")?.trim();
    if (!href || !shouldHandleInternalLink(href) || !onLinkActivate) {
      return;
    }

    event.preventDefault();
    onLinkActivate(href);
  };

  return (
    <article className="reader-row" data-block-id={block.blockId}>
      <section
        className={`reader-cell source-pane chapter-scope ${bodyClassName ?? ""}`.trim()}
        data-chapter-scope={chapterScopeId}
        dir={bodyDir}
        lang={bodyLang}
        onMouseOver={handleMouseOver}
        onMouseLeave={handleMouseLeave}
        onClick={handleClick}
      >
        <div className="reader-block-html" dangerouslySetInnerHTML={{ __html: sourceHtml }} />
      </section>
      <section
        className={`reader-cell target-pane chapter-scope ${bodyClassName ?? ""}`.trim()}
        data-chapter-scope={chapterScopeId}
        dir={bodyDir}
        lang={bodyLang}
        onMouseOver={handleMouseOver}
        onMouseLeave={handleMouseLeave}
        onClick={handleClick}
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
          <div className="reader-block-html" dangerouslySetInnerHTML={{ __html: translatedHtml }} />
        )}
      </section>
    </article>
  );
}

function getTranslatedHtml(
  block: NormalizedBlock,
  translation: TranslationSegmentRecord | undefined,
  activeSentenceId?: string,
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
    activeSentenceId,
  });
}

function shouldHandleInternalLink(href: string): boolean {
  if (!href || href.startsWith("#")) {
    return true;
  }

  const lower = href.toLowerCase();
  if (
    lower.startsWith("http:") ||
    lower.startsWith("https:") ||
    lower.startsWith("mailto:") ||
    lower.startsWith("tel:") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("javascript:")
  ) {
    return false;
  }

  return !/^[a-z]+:/i.test(href);
}
