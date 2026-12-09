import type { ChapterRecord, ReadingMode } from "../app/types";

export interface ChapterEntryIntent {
  chapterId: string;
  mode: "start" | "end";
}

export function computeBookProgress(input: {
  chapters: Pick<ChapterRecord, "chapterId">[];
  chapterWeights: number[];
  measuredPages: ReadonlyMap<string, number>;
  currentIndex: number;
  pageIndex: number;
  totalPages: number;
  stageHeight: number;
  colWidth: number;
  isTwoUp: boolean;
  fontSize: number;
  lineHeight: number;
  readingMode: ReadingMode;
}): { current: number; total: number; percent: number } {
  const linesPerCol = Math.max(6, Math.floor((input.stageHeight || 640) / (input.fontSize * input.lineHeight)));
  const charsPerLine = Math.max(18, Math.floor(input.colWidth / (input.fontSize * 0.54)));
  const density = input.readingMode === "interleaved" ? 0.44 : 0.78;
  const charsPerSpread = Math.max(300, linesPerCol * charsPerLine * (input.isTwoUp ? 2 : 1) * density);
  let before = 0;
  let total = 0;
  input.chapters.forEach((c, idx) => {
    const count = idx === input.currentIndex
      ? Math.max(1, input.totalPages)
      : input.measuredPages.get(c.chapterId) ?? Math.max(1, Math.round((input.chapterWeights[idx] ?? 0) / charsPerSpread));
    if (idx < input.currentIndex) before += count;
    total += count;
  });
  const safeTotal = Math.max(1, total);
  const current = Math.max(1, Math.min(safeTotal, before + Math.max(0, input.pageIndex) + 1));
  const percent = Math.min(100, Math.max(0, Math.round((current / safeTotal) * 100)));
  return { current, total: safeTotal, percent };
}

export function resolveChapterEntryPage(input: {
  chapterId: string;
  pages: number;
  currentPageIndex: number;
  chapterLoaded: boolean;
  entry: ChapterEntryIntent | null;
  anchorPage?: number;
}): { targetPage: number; consumedEntry: boolean } {
  const safePages = Math.max(1, input.pages);
  const matched = input.entry?.chapterId === input.chapterId ? input.entry : null;
  if (matched?.mode === "end") {
    return { targetPage: safePages - 1, consumedEntry: input.chapterLoaded };
  }
  if (matched?.mode === "start") {
    return { targetPage: 0, consumedEntry: input.chapterLoaded };
  }
  if (input.anchorPage !== undefined) {
    return { targetPage: Math.max(0, Math.min(safePages - 1, input.anchorPage)), consumedEntry: false };
  }
  return { targetPage: Math.max(0, Math.min(safePages - 1, input.currentPageIndex)), consumedEntry: false };
}
