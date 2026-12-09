import { memo, useLayoutEffect, useRef } from "react";
import type { ChapterRecord, ReadingMode, TranslationSegmentRecord } from "../app/types";
import { buildReaderTypographyOverrides } from "../services/readerStyles";
import { ReaderBlock, type ActivatedLink, type ReviewNote } from "./ReaderBlock";

export interface PagedChapterSlotProps {
  chapter: ChapterRecord;
  role: "prev" | "current" | "next";
  bookLanguage?: string;
  segmentsByBlockId: Record<string, TranslationSegmentRecord>;
  translating: boolean;
  readingMode: ReadingMode;
  peekActive: boolean;
  stageWidth: number;
  stageHeight: number;
  colWidth: number;
  colGap: number;
  stepWidth: number;
  pageIndex: number;
  onMeasurePages: (chapterId: string, pages: number) => void;
  stageRef?: (el: HTMLDivElement | null) => void;
  onLinkActivate: (link: ActivatedLink) => void;
  onRetryBlock: (blockId: string) => void;
  reviewingBlockId?: string;
  reviewBusy: boolean;
  reviewNotes: Record<string, ReviewNote>;
  onReviewBlock: (blockId: string) => void;
  onDismissReview: (blockId: string) => void;
  onRevertReview: (blockId: string) => void;
}

const PagedChapterBody = memo(function PagedChapterBody({
  chapter, bookLanguage, segmentsByBlockId, translating, readingMode, peekActive,
  stageHeight, colWidth, colGap, onLinkActivate, onRetryBlock,
  reviewingBlockId, reviewBusy, reviewNotes, onReviewBlock, onDismissReview, onRevertReview,
}: Omit<PagedChapterSlotProps, "role" | "stageWidth" | "stepWidth" | "pageIndex" | "onMeasurePages" | "stageRef">) {
  return (
    <div
      className={`reader-grid paged mode-${readingMode}`}
      style={{
        height: stageHeight ? `${stageHeight}px` : "100%",
        columnWidth: `${colWidth}px`,
        columnGap: `${colGap}px`,
      }}
    >
      <style>{chapter.styleText ?? ""}</style>
      <style>{buildReaderTypographyOverrides(chapter.chapterId)}</style>
      {chapter.blocks.map(block => (
        <ReaderBlock
          key={block.blockId} block={block} chapterScopeId={chapter.chapterId}
          bodyClassName={chapter.bodyClassName} bodyDir={chapter.bodyDir}
          bodyLang={chapter.bodyLang ?? bookLanguage} translation={segmentsByBlockId[block.blockId]}
          translating={translating} readingMode={readingMode} peekActive={peekActive}
          onLinkActivate={onLinkActivate} onRetryBlock={onRetryBlock}
          reviewing={reviewingBlockId === block.blockId}
          reviewBusy={reviewBusy}
          reviewNote={reviewNotes[block.blockId]}
          onReviewBlock={onReviewBlock}
          onDismissReview={onDismissReview} onRevertReview={onRevertReview}
        />
      ))}
    </div>
  );
});

export const PagedChapterSlot = memo(function PagedChapterSlot(props: PagedChapterSlotProps) {
  const {
    chapter, role, segmentsByBlockId, readingMode,
    stageWidth, stageHeight, colGap, stepWidth, pageIndex, onMeasurePages, stageRef,
  } = props;
  const localRef = useRef<HTMLDivElement | null>(null);
  const measuredPagesRef = useRef(1);
  const active = role === "current";

  useLayoutEffect(() => {
    const stage = localRef.current;
    if (!stage || !stageWidth || !stageHeight || stepWidth <= 1) return;
    const pages = Math.max(1, Math.ceil((stage.scrollWidth + colGap - 1) / stepWidth));
    measuredPagesRef.current = pages;
    onMeasurePages(chapter.chapterId, pages);
    if (role === "prev") stage.scrollLeft = Math.max(0, pages - 1) * stepWidth;
    else if (role === "next") stage.scrollLeft = 0;
  }, [chapter.chapterId, stageWidth, stageHeight, colGap, stepWidth, segmentsByBlockId, readingMode, onMeasurePages]);

  useLayoutEffect(() => {
    const stage = localRef.current;
    if (!stage || stepWidth <= 1) return;
    if (active) {
      const target = pageIndex * stepWidth;
      if (stage.scrollLeft !== target) stage.scrollLeft = target;
      return;
    }
    const target = role === "prev" ? Math.max(0, measuredPagesRef.current - 1) * stepWidth : 0;
    if (stage.scrollLeft === target) return;
    const frame = requestAnimationFrame(() => {
      if (localRef.current) localRef.current.scrollLeft = target;
    });
    return () => cancelAnimationFrame(frame);
  }, [active, role, pageIndex, stepWidth]);

  return (
    <div
      className={active ? "reader-paged-stage slot-active" : "reader-paged-stage slot-hidden"}
      aria-hidden={!active}
      ref={el => {
        localRef.current = el;
        if (active && stageRef) stageRef(el);
      }}
    >
      <PagedChapterBody
        chapter={chapter}
        bookLanguage={props.bookLanguage}
        segmentsByBlockId={segmentsByBlockId}
        translating={props.translating}
        readingMode={readingMode}
        peekActive={props.peekActive}
        stageHeight={stageHeight}
        colWidth={props.colWidth}
        colGap={colGap}
        onLinkActivate={props.onLinkActivate}
        onRetryBlock={props.onRetryBlock}
        reviewingBlockId={props.reviewingBlockId}
        reviewBusy={props.reviewBusy}
        reviewNotes={props.reviewNotes}
        onReviewBlock={props.onReviewBlock}
        onDismissReview={props.onDismissReview}
        onRevertReview={props.onRevertReview}
      />
    </div>
  );
});
