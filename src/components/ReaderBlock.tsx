import type { MouseEvent } from "react";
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
  activeSentenceId?: string;
  onSentenceEnter: (sentenceId: string) => void;
  onSentenceLeave: () => void;
}

export function ReaderBlock({
  block,
  chapterScopeId,
  bodyClassName,
  bodyDir,
  bodyLang,
  translation,
  activeSentenceId,
  onSentenceEnter,
  onSentenceLeave,
}: ReaderBlockProps) {
  const sourceHtml = annotateSourceHtmlWithSentences(block.sourceHtml, block.sentenceIds, activeSentenceId);
  const translatedHtml = getTranslatedHtml(block, translation, activeSentenceId);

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

  return (
    <article className="reader-row" data-block-id={block.blockId}>
      <section
        className={`reader-cell source-pane chapter-scope ${bodyClassName ?? ""}`.trim()}
        data-chapter-scope={chapterScopeId}
        dir={bodyDir}
        lang={bodyLang}
        onMouseOver={handleMouseOver}
        onMouseLeave={handleMouseLeave}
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
      >
        <div className="reader-block-html" dangerouslySetInnerHTML={{ __html: translatedHtml }} />
        {translation?.status === "failed" ? (
          <p className="reader-block-error muted">{translation.error ?? "Translation failed."}</p>
        ) : null}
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
    tagName: block.tagName,
    blockKind: block.kind,
    translatedText: translation?.translatedText ?? "",
    sentenceIds: block.sentenceIds,
    activeSentenceId,
  });
}
