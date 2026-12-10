import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { useAppContext } from "../app/AppContext";
import { useAsyncEffect } from "../app/useAsyncEffect";
import type {
  BookDossier, BookRecord, ChapterRecord, GlossaryEntry, ProgressRecord, ReadingMode,
  TranslationBatchPhase, TranslationJobRecord, TranslationProgressSnapshot,
  TranslationRunMode, TranslationSegmentRecord,
} from "../app/types";
import { ContentsOverlay, type ChapterTranslationState } from "../components/ContentsOverlay";
import { Icon } from "../components/Icon";
import { NotePopover, type NoteDraft } from "../components/NotePopover";
import { PagedChapterSlot } from "../components/PagedChapterSlot";
import { ReaderAppearancePopover } from "../components/ReaderAppearancePopover";
import { ReaderBlock, type ActivatedLink, type ReviewNote } from "../components/ReaderBlock";
import { TermPopover, type TermDraft } from "../components/TermPopover";
import { TermsPanel } from "../components/TermsPanel";
import { findOpeningChapter, PARSER_VERSION } from "../services/epub";
import {
  alignContradictionTarget, createTermEntry, detectGlossaryConflicts, detectTermContradictions, glossaryEntryId,
  guessTargetTermInContext, selectForChapter, type GlossaryConflict, type TermContradiction,
} from "../services/glossary";
import { collectChapterNotes, documentOfBlock, findNote, noteBodyText, type NoteTarget } from "../services/notes";
import { computeBookProgress, resolveChapterEntryPage, type ChapterEntryIntent } from "../services/pagination";
import { buildReaderTypographyOverrides, isBookFontFamily } from "../services/readerStyles";
import { toSnapshot, TranslationAdapter, type TranslationContextBlock } from "../services/translation";
import { resolvePath, sha256Hex, stripFragment, translationKey } from "../services/utils";
import type { ReaderProgressRepository } from "../storage/repositories";

const translationAdapter = new TranslationAdapter();
const LOOKAHEAD_CHAR_BUDGET = 4800;
const LOOKAHEAD_BLOCK_BUDGET = 36;
const EMPTY_SEGMENTS: Record<string, TranslationSegmentRecord> = {};
const PHASE_VERB: Record<TranslationBatchPhase, string> = { translate: "Translating", improve: "Refining" };
const viewportOf = (el: HTMLElement) => getComputedStyle(el).overflowY === "visible" ? document.documentElement : el;
const findFragment = (el: HTMLElement, id: string) => {
  const esc = CSS.escape(id);
  return el.querySelector<HTMLElement>(`#${esc}`) ?? el.querySelector<HTMLElement>(`a[name="${esc}"]`);
};

function useChapterSet() {
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const mark = (chapterId: string, present: boolean) => {
    setIds(cur => {
      if (cur.has(chapterId) === present) return cur;
      const next = new Set(cur);
      present ? next.add(chapterId) : next.delete(chapterId);
      return next;
    });
  };
  return [ids, mark] as const;
}

export function ReaderPage() {
  const { bookId = "", chapterId = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const {
    settings, saveSettings, libraryRepository, glossaryRepository,
    progressRepository, translationRepository, translationOrchestrator, epubIngestService,
  } = useAppContext();
  const { baseUrl, apiKey, model, targetLanguage, prompt } = settings;
  const preferredReadingMode = settings.readingMode ?? "bilingual";
  const connection = { baseUrl, apiKey, model, targetLanguage };

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pagedDeckRef = useRef<HTMLDivElement | null>(null);
  const pagedStageRef = useRef<HTMLDivElement | null>(null);
  const overflowRef = useRef<HTMLDivElement | null>(null);
  const restorePendingRef = useRef(true);
  const openChapterIdRef = useRef<string | undefined>(undefined);
  const visibleBlockIdRef = useRef<string | undefined>(undefined);
  const chapterEntryRef = useRef<ChapterEntryIntent | null>(null);
  const wheelCooldownRef = useRef(0);
  const stoppedChaptersRef = useRef<Set<string>>(new Set());
  const lookaheadRunningRef = useRef(false);
  const dossierPromiseRef = useRef<Promise<BookDossier | undefined> | null>(null);
  const dossierAbortRef = useRef<AbortController | null>(null);
  const [initialHydration] = useState(() => {
    const cachedBook = libraryRepository.getCachedBook(bookId);
    const cachedChapters = libraryRepository.getCachedChapters(bookId);
    const cachedProgressMap = progressRepository.getCachedProgressMap();
    if (!cachedBook || !cachedChapters?.length || !cachedProgressMap) return null;
    const resolved = cachedChapters.find(c => c.chapterId === chapterId) ?? cachedChapters[0];
    if (!resolved) return null;
    const key = { bookId, chapterId: resolved.chapterId, targetLanguage };
    const cachedSegments = translationRepository.getCachedSegments(key);
    if (!cachedSegments) return null;
    const cachedJob = translationRepository.getCachedJob(key);
    const progress = cachedProgressMap[bookId];
    return {
      book: cachedBook,
      chapters: cachedChapters,
      chapterId: resolved.chapterId,
      segments: Object.fromEntries(cachedSegments.map(s => [s.blockId, s])),
      job: cachedJob ? toSnapshot(cachedJob) : null,
      progress: progress?.chapterId === resolved.chapterId ? progress : null,
    };
  });
  const [book, setBook] = useState<BookRecord | null>(() => initialHydration?.book ?? null);
  const [chapters, setChapters] = useState<ChapterRecord[]>(() => initialHydration?.chapters ?? []);
  const currentChapter = useMemo(
    () => (chapters.length ? (chapters.find(c => c.chapterId === chapterId) ?? chapters[0]) : null),
    [chapters, chapterId],
  );
  openChapterIdRef.current = currentChapter?.chapterId;
  const [segmentsByChapter, setSegmentsByChapter] = useState<Record<string, Record<string, TranslationSegmentRecord>>>(
    () => (initialHydration ? { [initialHydration.chapterId]: initialHydration.segments } : {}),
  );
  const segmentsByBlockId = currentChapter ? (segmentsByChapter[currentChapter.chapterId] ?? EMPTY_SEGMENTS) : EMPTY_SEGMENTS;
  const setChapterSegments = useCallback((chId: string, updater: Record<string, TranslationSegmentRecord> | ((cur: Record<string, TranslationSegmentRecord>) => Record<string, TranslationSegmentRecord>)) => {
    setSegmentsByChapter(cur => {
      const prev = cur[chId] ?? EMPTY_SEGMENTS;
      const next = typeof updater === "function" ? updater(prev) : updater;
      return next === prev ? cur : { ...cur, [chId]: next };
    });
  }, []);
  const [job, setJob] = useState<TranslationProgressSnapshot | null>(() => initialHydration?.job ?? null);
  const [bootLoading, setBootLoading] = useState(() => !initialHydration);
  const [neighborsReady, setNeighborsReady] = useState(false);
  const [chapterLoading, setChapterLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [promptHash, setPromptHash] = useState("");
  const [bookTerms, setBookTerms] = useState<GlossaryEntry[]>([]);
  const [dossierBusy, setDossierBusy] = useState(false);
  const [runningChapterIds, markRunning] = useChapterSet();
  const [stoppingChapterIds, markStopping] = useChapterSet();
  const [termDraft, setTermDraft] = useState<TermDraft | null>(null);
  const [noteDraft, setNoteDraft] = useState<NoteDraft | null>(null);
  const [noteTranslating, setNoteTranslating] = useState(false);
  const [notesRemainingByChapter, setNotesRemainingByChapter] = useState<Record<string, number>>({});
  const [fixingTerm, setFixingTerm] = useState<{ chapterId: string; sourceTerm: string } | null>(null);
  const [contentsOpen, setContentsOpen] = useState(false);
  const [chapterStates, setChapterStates] = useState<Record<string, ChapterTranslationState>>({});
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [headerHovered, setHeaderHovered] = useState(false);
  const [stageBox, setStageBox] = useState({ width: 0, height: 0 });
  const [pageIndex, setPageIndex] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [windowCenterId, setWindowCenterId] = useState<string | undefined>(undefined);
  const [lookaheadTick, setLookaheadTick] = useState(0);
  const measuredPagesRef = useRef<Map<string, number>>(new Map());
  const chapterCacheRef = useRef<Map<string, { segments: Record<string, TranslationSegmentRecord>; job: TranslationProgressSnapshot | null }>>(
    new Map(initialHydration ? [[
      translationKey({ bookId, chapterId: initialHydration.chapterId, targetLanguage }),
      { segments: initialHydration.segments, job: initialHydration.job },
    ]] : []),
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [reviewingBlock, setReviewingBlock] = useState<{ chapterId: string; blockId: string } | null>(null);
  const [reviewNotes, setReviewNotes] = useState<Record<string, ReviewNote>>({});
  const [restoreTarget, setRestoreTarget] = useState<{ chapterId: string; progress: ProgressRecord | null } | null>(
    () => (initialHydration ? { chapterId: initialHydration.chapterId, progress: initialHydration.progress } : null),
  );

  const currentIndex = chapters.findIndex(c => c.chapterId === currentChapter?.chapterId);
  const previousChapter = currentIndex > 0 ? chapters[currentIndex - 1] : undefined;
  const nextChapter = currentIndex >= 0 ? chapters[currentIndex + 1] : undefined;
  const chapterByDocument = useMemo(() => {
    const map = new Map<string, ChapterRecord>();
    for (const c of chapters) {
      map.set(stripFragment(c.href), c);
      for (const b of c.blocks) { const path = documentOfBlock(b); if (path) map.set(path, c); }
    }
    return map;
  }, [chapters]);
  const segments = Object.values(segmentsByBlockId);
  const failedCount = segments.filter(s => s.status === "failed").length;
  const translatedCount = segments.filter(s => s.status === "completed" && !!s.translatedText).length;
  const translationEnabled = book?.translationEnabled === true;
  const readingMode: ReadingMode = !translationEnabled && translatedCount === 0 ? "source-focus" : preferredReadingMode;
  const isPaged = readingMode !== "bilingual";
  const totalBlocks = currentChapter?.blocks.filter(b => b.translatable && b.sourceText.trim()).length ?? 0;
  const translationStopping = !!currentChapter && stoppingChapterIds.has(currentChapter.chapterId);
  const translationBusy = dossierBusy || job?.status === "running" || (!!currentChapter && runningChapterIds.has(currentChapter.chapterId)) || translationStopping;
  const notesRemaining = currentChapter ? (notesRemainingByChapter[currentChapter.chapterId] ?? 0) : 0;
  const canRetranslate = translatedCount > 0 && !translationBusy;
  const chapterTerms = useMemo(() => selectForChapter(bookTerms, currentChapter?.chapterId), [bookTerms, currentChapter?.chapterId]);
  const glossaryConflicts = useMemo(() => detectGlossaryConflicts(chapterTerms, currentChapter, segmentsByBlockId), [chapterTerms, currentChapter, segmentsByBlockId]);
  const termContradictions = useMemo(() => detectTermContradictions(chapterTerms), [chapterTerms]);
  const attentionCount = glossaryConflicts.length + termContradictions.length;
  const completedBlocks = Math.min(translatedCount, totalBlocks);
  const jobId = currentChapter ? translationKey({ bookId, chapterId: currentChapter.chapterId, targetLanguage }) : "";
  const translationOptions = { ...connection, prompt, promptHash, refine: settings.refineTranslation !== false };
  const hasCredentials = (action: string) => {
    if (apiKey && baseUrl && model) return true;
    setError(`Please configure Base URL, API key, and model in Settings before ${action}.`);
    return false;
  };
  const controlsVisible = headerHovered || appearanceOpen || overflowOpen || contentsOpen || sidebarOpen || !!error;
  const activeStatus = statusReadout({
    dossierBusy, status: job?.status, phase: job?.phase, stopping: translationStopping,
    notesRemaining, completedBlocks, totalBlocks,
  });
  const isTwoUp = stageBox.width >= 1060;
  const colGap = isTwoUp ? 64 : 48;
  const colWidth = stageBox.width > 0 ? (isTwoUp ? (stageBox.width - colGap) / 2 : stageBox.width) : 640;
  const stepWidth = stageBox.width > 0 ? stageBox.width + colGap : 1;
  const chapterWeights = useMemo(
    () => chapters.map(c => c.blocks.filter(b => b.translatable).reduce((sum, b) => sum + b.sourceText.trim().length, 0)),
    [chapters],
  );
  const bookProgress = useMemo(() => computeBookProgress({
    chapters, chapterWeights, measuredPages: measuredPagesRef.current,
    currentIndex, pageIndex, totalPages, stageHeight: stageBox.height,
    colWidth, isTwoUp, fontSize: settings.fontSize, lineHeight: settings.lineHeight, readingMode,
  }), [chapters, chapterWeights, currentIndex, totalPages, pageIndex, stageBox.height, colWidth, isTwoUp, settings.fontSize, settings.lineHeight, readingMode]);

  useAsyncEffect(async signal => {
    const value = await sha256Hex(prompt);
    if (!signal.aborted) setPromptHash(value.slice(0, 16));
  }, [prompt]);

  const cacheContextRef = useRef(`${bookId}::${targetLanguage}`);

  useAsyncEffect(async signal => {
    const hasWarm = !!initialHydration && initialHydration.book.id === bookId;
    if (!hasWarm) setBootLoading(true);
    setNeighborsReady(false);
    try {
      const [nextBook, nextChapters, initialProgress, initialTranslation] = await Promise.all([
        libraryRepository.getBook(bookId),
        libraryRepository.getChapters(bookId),
        progressRepository.getProgress(bookId),
        chapterId ? readChapterTranslation(chapterId) : Promise.resolve(null),
      ]);
      if (signal.aborted) return;
      if (!nextBook || !nextChapters.length) {
        setError("Book not found."); setBook(null); setChapters([]); return;
      }
      let activeBook = nextBook;
      let activeChapters = nextChapters;
      if (nextChapters.some(c => (c.parserVersion ?? 0) < PARSER_VERSION || c.blocks.some(b => !b.tagName))) {
        const reparsed = await epubIngestService.ingest(new File([nextBook.fileBlob], nextBook.fileName, { type: "application/epub+zip" }));
        const refreshed = { ...nextBook, ...reparsed.book, createdAt: nextBook.createdAt, updatedAt: new Date().toISOString() };
        await libraryRepository.saveBook(refreshed);
        await libraryRepository.replaceChapters(bookId, reparsed.chapters);
        translationRepository.invalidateBook(bookId);
        if (signal.aborted) return;
        activeBook = refreshed;
        activeChapters = reparsed.chapters;
      }
      const resolvedChapter = activeChapters.find(c => c.chapterId === chapterId) ?? activeChapters[0];
      if (resolvedChapter) {
        const resolvedTranslation = resolvedChapter.chapterId === chapterId && initialTranslation
          ? initialTranslation
          : await readChapterTranslation(resolvedChapter.chapterId);
        if (signal.aborted) return;
        const cacheKey = translationKey({ bookId, chapterId: resolvedChapter.chapterId, targetLanguage });
        chapterCacheRef.current.set(cacheKey, resolvedTranslation);
        setChapterSegments(resolvedChapter.chapterId, resolvedTranslation.segments);
        setJob(resolvedTranslation.job);
        setRestoreTarget({
          chapterId: resolvedChapter.chapterId,
          progress: initialProgress?.chapterId === resolvedChapter.chapterId ? initialProgress : null,
        });
      }
      setBook(activeBook);
      setChapters(activeChapters);
      setError(null);
    } catch (err) { if (!signal.aborted) setError(err instanceof Error ? err.message : "Failed to load reader."); }
    finally { if (!signal.aborted) setBootLoading(false); }
  }, [bookId, epubIngestService, libraryRepository]);

  useEffect(() => {
    if (bootLoading || !currentChapter || neighborsReady) return;
    let timer: number | undefined;
    const frame = requestAnimationFrame(() => {
      timer = window.setTimeout(() => setNeighborsReady(true), 50);
    });
    return () => { cancelAnimationFrame(frame); if (timer !== undefined) window.clearTimeout(timer); };
  }, [bootLoading, currentChapter, neighborsReady]);

  const pagedSlots = useMemo(() => {
    if (!isPaged || !currentChapter) return [];
    if (!neighborsReady) return [{ chapter: currentChapter, role: "current" as const }];
    const centerIdx = windowCenterId ? chapters.findIndex(c => c.chapterId === windowCenterId) : currentIndex;
    const baseIdx = centerIdx >= 0 ? centerIdx : currentIndex;
    const candidates = [chapters[baseIdx - 1], chapters[baseIdx], chapters[baseIdx + 1]].filter((c): c is ChapterRecord => !!c);
    if (!candidates.some(c => c.chapterId === currentChapter.chapterId)) candidates.push(currentChapter);
    return candidates.map(ch => ({
      chapter: ch,
      role: (ch.chapterId === currentChapter.chapterId ? "current" : ch.order < currentChapter.order ? "prev" : "next") as "prev" | "current" | "next",
    }));
  }, [isPaged, chapters, currentChapter, currentIndex, windowCenterId, neighborsReady]);

  useEffect(() => {
    if (!isPaged || !currentChapter) return;
    const centerIdx = windowCenterId ? chapters.findIndex(c => c.chapterId === windowCenterId) : -1;
    const inMountedWindow = centerIdx >= 0 && Math.abs(centerIdx - currentIndex) <= 1;
    if (!inMountedWindow) {
      setWindowCenterId(currentChapter.chapterId);
      return;
    }
    if (windowCenterId === currentChapter.chapterId) return;
    const timer = window.setTimeout(() => setWindowCenterId(currentChapter.chapterId), 140);
    return () => window.clearTimeout(timer);
  }, [isPaged, chapters, currentChapter, currentIndex, windowCenterId]);

  useEffect(() => {
    const nextCtx = `${bookId}::${targetLanguage}`;
    if (cacheContextRef.current === nextCtx) return;
    cacheContextRef.current = nextCtx;
    chapterCacheRef.current.clear();
    setSegmentsByChapter({});
  }, [bookId, targetLanguage]);

  useEffect(() => {
    if (!currentChapter) return;
    setNoteDraft(null); setTermDraft(null);
    if (currentChapter.chapterId !== chapterId) {
      navigate(`/reader/${bookId}/${encodeURIComponent(currentChapter.chapterId)}`, { replace: true });
    }
  }, [bookId, chapterId, currentChapter, navigate]);

  useAsyncEffect(async signal => {
    if (!bookId) { setBookTerms([]); return; }
    const loaded = await glossaryRepository.listBookEntries(bookId, targetLanguage);
    if (!signal.aborted) setBookTerms(loaded);
  }, [bookId, glossaryRepository, targetLanguage]);

  useAsyncEffect(async signal => {
    if (!currentChapter) { setJob(null); return; }
    const cacheKey = translationKey({ bookId, chapterId: currentChapter.chapterId, targetLanguage });
    const cached = chapterCacheRef.current.get(cacheKey);
    if (!cached) setChapterLoading(true);
    try {
      const [progress, translation] = await Promise.all([
        progressRepository.getProgress(bookId), readChapterTranslation(currentChapter.chapterId),
      ]);
      if (signal.aborted) return;
      const unchanged = cached
        && segmentsEqual(cached.segments, translation.segments)
        && cached.job?.status === translation.job?.status
        && cached.job?.completedBlocks === translation.job?.completedBlocks;
      chapterCacheRef.current.set(cacheKey, translation);
      if (!unchanged) {
        setChapterSegments(currentChapter.chapterId, translation.segments);
        setJob(translation.job);
      }
      if (!cached) {
        setRestoreTarget({ chapterId: currentChapter.chapterId, progress: progress?.chapterId === currentChapter.chapterId ? progress : null });
      }
      setError(null);
    } catch (err) { if (!signal.aborted) setError(err instanceof Error ? err.message : "Failed to load chapter."); }
    finally { if (!signal.aborted) setChapterLoading(false); }
  }, [bookId, currentChapter, progressRepository, setChapterSegments, targetLanguage, translationRepository]);

  useAsyncEffect(async signal => {
    if (!neighborsReady) return;
    const indices = [currentIndex - 2, currentIndex - 1, currentIndex + 1, currentIndex + 2];
    const neighbors = indices.map(i => chapters[i]).filter((c): c is ChapterRecord => !!c);
    await Promise.all(neighbors.map(async neighbor => {
      if (signal.aborted) return;
      const cacheKey = translationKey({ bookId, chapterId: neighbor.chapterId, targetLanguage });
      let data = chapterCacheRef.current.get(cacheKey);
      if (!data) {
        data = await readChapterTranslation(neighbor.chapterId);
        if (signal.aborted) return;
        chapterCacheRef.current.set(cacheKey, data);
      }
      setChapterSegments(neighbor.chapterId, data.segments);
    }));
  }, [bookId, chapters, currentIndex, neighborsReady, setChapterSegments, targetLanguage, translationRepository]);

  useAsyncEffect(async signal => {
    if (!contentsOpen || !chapters.length) return;
    const entries = await Promise.all(chapters.map(async c => {
      const segs = await translationRepository.getSegments({ bookId, chapterId: c.chapterId, targetLanguage });
      const total = c.blocks.filter(b => b.translatable && b.sourceText.trim()).length;
      const completed = segs.filter(s => s.status === "completed" && !!s.translatedText).length;
      return [c.chapterId, { completedBlocks: completed, totalBlocks: total, complete: total > 0 && completed >= total }] as const;
    }));
    if (!signal.aborted) setChapterStates(Object.fromEntries(entries));
  }, [bookId, chapters, contentsOpen, targetLanguage, translationRepository]);

  useLayoutEffect(() => {
    visibleBlockIdRef.current = undefined;
    if (isPaged) {
      if (currentChapter && chapterEntryRef.current?.chapterId === currentChapter.chapterId && chapterEntryRef.current.mode === "end") {
        const known = measuredPagesRef.current.get(currentChapter.chapterId);
        setPageIndex(known ? Math.max(0, known - 1) : 0);
      } else {
        setPageIndex(0);
      }
      return;
    }
    if (!currentChapter || !scrollRef.current) return;
    restorePendingRef.current = true;
    viewportOf(scrollRef.current).scrollTo({ top: 0 });
  }, [currentChapter, isPaged]);

  useLayoutEffect(() => {
    if (!isPaged || bootLoading) return;
    const el = pagedDeckRef.current;
    if (!el) return;
    const measure = () => {
      const w = Math.floor(el.clientWidth);
      const h = Math.floor(el.clientHeight);
      setStageBox(cur => (cur.width === w && cur.height === h ? cur : { width: w, height: h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isPaged, bootLoading]);

  const handleMeasurePages = useCallback((chId: string, pages: number) => {
    measuredPagesRef.current.set(chId, pages);
    if (chId === openChapterIdRef.current) setTotalPages(cur => (cur === pages ? cur : pages));
  }, []);

  const setActiveStageRef = useCallback((el: HTMLDivElement | null) => {
    pagedStageRef.current = el;
  }, []);

  useEffect(() => {
    measuredPagesRef.current.clear();
  }, [stageBox.width, stageBox.height, settings.fontSize, settings.lineHeight, settings.paragraphSpacing, settings.fontFamily, readingMode]);

  useLayoutEffect(() => {
    if (!isPaged || !currentChapter || !stageBox.width || !stageBox.height) return;
    const stage = pagedStageRef.current;
    if (!stage) return;
    const pages = Math.max(1, Math.ceil((stage.scrollWidth + colGap - 1) / stepWidth));
    measuredPagesRef.current.set(currentChapter.chapterId, pages);
    setTotalPages(pages);

    const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
    let fragment = rawHash;
    if (rawHash) try { fragment = decodeURIComponent(rawHash); } catch {}

    const chapterLoaded = restoreTarget?.chapterId === currentChapter.chapterId || chapterCacheRef.current.has(translationKey({ bookId, chapterId: currentChapter.chapterId, targetLanguage }));
    let anchorPage: number | undefined;
    if (fragment) {
      const node = findFragment(stage, fragment);
      if (node) anchorPage = pageOfElement(stage, node, stepWidth, pages);
    } else {
      const anchorId = visibleBlockIdRef.current
        ?? (restoreTarget?.chapterId === currentChapter.chapterId ? restoreTarget.progress?.blockId : undefined);
      const node = anchorId ? stage.querySelector<HTMLElement>(`.reader-row[data-block-id="${CSS.escape(anchorId)}"]`) : null;
      if (node) {
        const basePage = pageOfElement(stage, node, stepWidth, pages);
        const savedOffset = !visibleBlockIdRef.current && restoreTarget?.chapterId === currentChapter.chapterId
          ? (restoreTarget.progress?.intraBlockOffset ?? 0)
          : 0;
        const pageDelta = Number.isInteger(savedOffset) && savedOffset > 0 && savedOffset < 20 ? savedOffset : 0;
        anchorPage = Math.min(pages - 1, basePage + pageDelta);
      }
    }
    const resolved = resolveChapterEntryPage({
      chapterId: currentChapter.chapterId, pages, currentPageIndex: pageIndex,
      chapterLoaded, entry: chapterEntryRef.current, anchorPage,
    });
    if (resolved.consumedEntry) chapterEntryRef.current = null;
    const targetPage = resolved.targetPage;

    stage.scrollLeft = targetPage * stepWidth;
    setPageIndex(targetPage);
    if (chapterLoaded && (!visibleBlockIdRef.current || resolved.consumedEntry)) {
      const firstId = findFirstVisiblePagedBlockId(stage);
      if (firstId) {
        visibleBlockIdRef.current = firstId;
        if (resolved.consumedEntry) {
          const node = stage.querySelector<HTMLElement>(`.reader-row[data-block-id="${CSS.escape(firstId)}"]`);
          const pageDelta = node ? Math.max(0, targetPage - pageOfElement(stage, node, stepWidth, pages)) : 0;
          void progressRepository.saveProgress({
            bookId: currentChapter.bookId, chapterId: currentChapter.chapterId,
            blockId: firstId, intraBlockOffset: pageDelta, updatedAt: new Date().toISOString(),
          });
        }
      }
    }
  }, [
    isPaged, currentChapter, restoreTarget, location.hash, stageBox.width, stageBox.height,
    colGap, stepWidth, segmentsByBlockId, settings.fontSize, settings.lineHeight,
    settings.paragraphSpacing, settings.fontFamily, readingMode,
  ]);

  useLayoutEffect(() => {
    if (isPaged) return;
    const container = scrollRef.current;
    if (!container || !currentChapter || restoreTarget?.chapterId !== currentChapter.chapterId) return;
    const settle = () => { restorePendingRef.current = false; };
    const rawHash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
    let fragment = rawHash;
    if (rawHash) try { fragment = decodeURIComponent(rawHash); } catch {}
    const progress = restoreTarget.progress;
    const node = fragment
      ? findFragment(container, fragment)
      : progress && container.querySelector<HTMLElement>(`.reader-row[data-block-id="${CSS.escape(progress.blockId)}"]`);
    if (!node) { settle(); return; }
    return positionReader(container, node, fragment ? 0 : progress!.intraBlockOffset, settle);
  }, [isPaged, currentChapter, location.hash, restoreTarget]);

  useEffect(() => () => { dossierAbortRef.current?.abort(); }, [bookId]);

  useEffect(() => {
    if (isPaged) return;
    const container = scrollRef.current;
    if (!container || !currentChapter) return;
    const rows = container.querySelectorAll<HTMLElement>(":scope > .reader-grid > .reader-row");
    let saveTimer: number | undefined;
    const onScroll = () => {
      if (restorePendingRef.current) return;
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        const blockId = findTopVisibleRow(container, rows)?.dataset.blockId;
        if (blockId) {
          visibleBlockIdRef.current = blockId;
          setLookaheadTick(t => t + 1);
        }
        void persistProgress(currentChapter, container, rows, progressRepository);
      }, 180);
    };
    const onUnload = () => { if (!restorePendingRef.current) void persistProgress(currentChapter, container, rows, progressRepository); };
    container.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("beforeunload", onUnload);
    return () => {
      container.removeEventListener("scroll", onScroll);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("beforeunload", onUnload);
      window.clearTimeout(saveTimer);
    };
  }, [isPaged, currentChapter, nextChapter, progressRepository]);

  const goToPage = useCallback((next: number) => {
    if (!isPaged || !currentChapter) return;
    const stage = pagedStageRef.current;
    if (!stage) return;
    if (next < 0) {
      if (previousChapter) {
        chapterEntryRef.current = { chapterId: previousChapter.chapterId, mode: "end" };
        navigateChapter(previousChapter.chapterId);
      }
      return;
    }
    if (next >= totalPages) {
      if (nextChapter) {
        chapterEntryRef.current = { chapterId: nextChapter.chapterId, mode: "start" };
        navigateChapter(nextChapter.chapterId);
      }
      return;
    }
    stage.scrollLeft = next * stepWidth;
    setPageIndex(next);
    const blockId = findFirstVisiblePagedBlockId(stage);
    if (blockId) {
      visibleBlockIdRef.current = blockId;
      setLookaheadTick(t => t + 1);
      const node = stage.querySelector<HTMLElement>(`.reader-row[data-block-id="${CSS.escape(blockId)}"]`);
      const pageDelta = node ? Math.max(0, next - pageOfElement(stage, node, stepWidth, totalPages)) : 0;
      void progressRepository.saveProgress({
        bookId: currentChapter.bookId, chapterId: currentChapter.chapterId,
        blockId, intraBlockOffset: pageDelta, updatedAt: new Date().toISOString(),
      });
    }
  }, [isPaged, currentChapter, previousChapter, nextChapter, totalPages, stepWidth, progressRepository]);

  useEffect(() => {
    const isEditable = (el: EventTarget | null) =>
      el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.tagName === "BUTTON" || el.isContentEditable);
    const onKeyDown = (e: KeyboardEvent) => {
      if (contentsOpen || isEditable(e.target)) return;
      if (isPaged) {
        if (e.key === "ArrowRight" || e.key === "PageDown") { e.preventDefault(); goToPage(pageIndex + 1); return; }
        if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); goToPage(pageIndex - 1); return; }
        if (e.code === "Space") {
          e.preventDefault();
          goToPage(e.shiftKey ? pageIndex - 1 : pageIndex + 1);
          return;
        }
      } else {
        if (e.key === "ArrowLeft" && previousChapter) navigateChapter(previousChapter.chapterId);
        if (e.key === "ArrowRight" && nextChapter) navigateChapter(nextChapter.chapterId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => { window.removeEventListener("keydown", onKeyDown); };
  }, [contentsOpen, isPaged, goToPage, pageIndex, nextChapter, previousChapter]);

  useEffect(() => {
    if (bootLoading || chapterLoading || !currentChapter || !book || !jobId) return;
    if (!translationEnabled || !apiKey || !baseUrl || !model || stoppedChaptersRef.current.has(jobId)) return;
    void blockActionsRef.current.ensureLookahead();
  }, [bootLoading, chapterLoading, currentChapter, book, jobId, translationEnabled, apiKey, baseUrl, model, restoreTarget, lookaheadTick]);

  useEffect(() => {
    if (!overflowOpen) return;
    const onDown = (e: MouseEvent) => { if (!overflowRef.current?.contains(e.target as Node)) setOverflowOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOverflowOpen(false); };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [overflowOpen]);

  const subscribedChapterId = currentChapter?.chapterId;
  useEffect(() => {
    if (!jobId || !subscribedChapterId) return;
    const active = translationOrchestrator.getActiveJob(jobId);
    if (active) setJob(active);
    return translationOrchestrator.subscribe(jobId, ({ job: nextJob, segments: nextSegs, clearedBlockIds }) => {
      setJob(nextJob);
      if (clearedBlockIds?.length) {
        const discarded = new Set(clearedBlockIds);
        setChapterSegments(subscribedChapterId, cur => Object.fromEntries(Object.entries(cur).filter(([id]) => !discarded.has(id))));
      }
      if (nextSegs?.length) {
        setChapterSegments(subscribedChapterId, cur => ({ ...cur, ...Object.fromEntries(nextSegs.map(s => [s.blockId, s])) }));
      }
      if (nextJob.status !== "running") void reloadChapter(subscribedChapterId);
    });
  }, [jobId, setChapterSegments, subscribedChapterId, translationOrchestrator]);

  const navigateChapter = (id: string, fragment?: string) => {
    if (fragment && id === currentChapter?.chapterId) {
      if (isPaged && pagedStageRef.current) {
        const node = findFragment(pagedStageRef.current, fragment);
        if (node) { goToPage(pageOfElement(pagedStageRef.current, node, stepWidth, totalPages)); return; }
      } else if (scrollRef.current) {
        const target = findFragment(scrollRef.current, fragment);
        if (target) { positionReader(scrollRef.current, target, 0); return; }
      }
    }
    if (chapterEntryRef.current?.chapterId !== id && !fragment) {
      chapterEntryRef.current = { chapterId: id, mode: "start" };
    }
    const commitNav = (loaded: { segments: Record<string, TranslationSegmentRecord>; job: TranslationProgressSnapshot | null }) => {
      setChapterSegments(id, loaded.segments);
      navigate(`/reader/${bookId}/${encodeURIComponent(id)}${fragment ? `#${encodeURIComponent(fragment)}` : ""}`);
    };
    const cacheKey = translationKey({ bookId, chapterId: id, targetLanguage });
    const cached = chapterCacheRef.current.get(cacheKey);
    if (cached) {
      commitNav(cached);
      return;
    }
    void readChapterTranslation(id).then(loaded => {
      chapterCacheRef.current.set(cacheKey, loaded);
      commitNav(loaded);
    });
  };
  const chapterGlossary = (id: string) => glossaryRepository.listResolvedEntries(bookId, targetLanguage).then(e => selectForChapter(e, id));
  const readChapterTranslation = async (id: string) => {
    const key = { bookId, chapterId: id, targetLanguage };
    const [segs, storedJob] = await Promise.all([translationRepository.getSegments(key), translationRepository.getJob(key)]);
    return { segments: Object.fromEntries(segs.map(s => [s.blockId, s])), job: storedJob ? toSnapshot(storedJob) : null };
  };
  const reloadChapter = async (id: string) => {
    const t = await readChapterTranslation(id);
    chapterCacheRef.current.set(translationKey({ bookId, chapterId: id, targetLanguage }), t);
    setChapterSegments(id, t.segments);
    if (openChapterIdRef.current === id) setJob(t.job);
  };
  const setNotesRemaining = (id: string, n: number) => setNotesRemainingByChapter(cur => {
    if ((cur[id] ?? 0) === n) return cur;
    const next = { ...cur };
    if (n) next[id] = n; else delete next[id];
    return next;
  });

  async function ensureBookDossier(force = false): Promise<BookDossier | undefined> {
    if (!book || !apiKey || !baseUrl || !model) return book?.dossier;
    if (!force && book.dossier?.targetLanguage === targetLanguage) return book.dossier;
    if (!force && dossierPromiseRef.current) return dossierPromiseRef.current;
    const excerpt = collectDossierSample(chapters);
    if (!excerpt) return book.dossier;
    dossierAbortRef.current?.abort();
    const controller = new AbortController();
    dossierAbortRef.current = controller;
    const task = (async (): Promise<BookDossier | undefined> => {
      setDossierBusy(true);
      try {
        const dossier = await translationAdapter.buildBookDossier({
          baseUrl, apiKey, model: settings.dossierModel?.trim() || model,
          sourceLanguage: book.language, targetLanguage,
          title: book.title, author: book.author, excerpt,
          signal: controller.signal, timeoutMs: 120_000,
        });
        if (!dossier || controller.signal.aborted) return book.dossier;
        const updated: BookRecord = { ...book, dossier, updatedAt: new Date().toISOString() };
        await libraryRepository.saveBook(updated);
        setBook(updated);
        return dossier;
      } catch (err) {
        if (controller.signal.aborted) return book.dossier;
        if (force) setError(`Rebuilding book dossier failed: ${err instanceof Error ? err.message : String(err)}`);
        else console.warn("Book dossier generation skipped", err);
        return book.dossier;
      } finally {
        setDossierBusy(false);
        dossierPromiseRef.current = null;
      }
    })();
    dossierPromiseRef.current = task;
    return task;
  }

  async function setBookTranslationEnabled(enabled: boolean) {
    if (!book) return;
    if (enabled && !hasCredentials("translating")) return;
    const updated: BookRecord = { ...book, translationEnabled: enabled, updatedAt: new Date().toISOString() };
    await libraryRepository.saveBook(updated);
    setBook(updated);
    if (enabled) {
      if (jobId) stoppedChaptersRef.current.delete(jobId);
      if (preferredReadingMode === "source-focus") {
        void saveSettings({ ...settings, readingMode: "interleaved" });
      }
      setLookaheadTick(t => t + 1);
    } else if (translationBusy) {
      await stopTranslation();
    }
  }

  async function ensureLookahead() {
    if (!book || !book.translationEnabled || !currentChapter || !apiKey || !baseUrl || !model || lookaheadRunningRef.current) return;
    if (stoppedChaptersRef.current.has(jobId) || translationOrchestrator.getActiveJob(jobId)) return;
    lookaheadRunningRef.current = true;
    try {
      const anchorBlockId = visibleBlockIdRef.current
        ?? (restoreTarget?.chapterId === currentChapter.chapterId ? restoreTarget.progress?.blockId : undefined);
      let charBudget = LOOKAHEAD_CHAR_BUDGET;
      let blockBudget = LOOKAHEAD_BLOCK_BUDGET;
      let target: { chapter: ChapterRecord; blockIds: string[] } | undefined;

      for (let idx = currentIndex; idx >= 0 && idx < chapters.length && charBudget > 0 && blockBudget > 0; idx++) {
        const ch = chapters[idx];
        const translatable = ch.blocks.filter(b => b.translatable && b.sourceText.trim());
        const startPos = idx === currentIndex && anchorBlockId
          ? Math.max(0, translatable.findIndex(b => b.blockId === anchorBlockId))
          : 0;
        const windowBlocks: ChapterRecord["blocks"] = [];
        for (let j = startPos; j < translatable.length && charBudget > 0 && blockBudget > 0; j++) {
          const b = translatable[j];
          windowBlocks.push(b);
          charBudget -= b.sourceText.trim().length;
          blockBudget -= 1;
        }
        if (!windowBlocks.length) continue;

        const chKey = translationKey({ bookId, chapterId: ch.chapterId, targetLanguage });
        const segMap = idx === currentIndex
          ? segmentsByBlockId
          : (chapterCacheRef.current.get(chKey) ?? await readChapterTranslation(ch.chapterId)).segments;
        const missingIds = windowBlocks
          .filter(b => {
            const seg = segMap[b.blockId];
            return !(seg?.status === "completed" && seg.translatedText) && seg?.status !== "failed";
          })
          .map(b => b.blockId);
        if (missingIds.length) {
          target = { chapter: ch, blockIds: missingIds };
          break;
        }
      }

      if (!target) return;
      const dossier = await ensureBookDossier(false);
      const glossaryEntries = await chapterGlossary(target.chapter.chapterId);
      const targetId = target.chapter.chapterId;
      if (targetId === openChapterIdRef.current) markRunning(targetId, true);
      try {
        await translationOrchestrator.translateChapter({
          bookId, chapterId: targetId, blocks: target.chapter.blocks,
          ...translationOptions, dossier, glossaryEntries, mode: "resume",
          onlyBlockIds: target.blockIds, maxBatches: 1,
        });
        const fresh = await readChapterTranslation(targetId);
        chapterCacheRef.current.set(translationKey({ bookId, chapterId: targetId, targetLanguage }), fresh);
        setChapterSegments(targetId, fresh.segments);
        if (targetId === openChapterIdRef.current) setJob(fresh.job);
        const madeProgress = target.blockIds.some(id => fresh.segments[id]?.status === "completed" && !!fresh.segments[id]?.translatedText);
        if (madeProgress && !stoppedChaptersRef.current.has(jobId)) {
          window.setTimeout(() => setLookaheadTick(t => t + 1), 60);
        }
      } finally {
        if (targetId === openChapterIdRef.current) markRunning(targetId, false);
      }
    } catch (err) {
      console.warn("Lookahead translation paused", err);
    } finally {
      lookaheadRunningRef.current = false;
    }
  }

  async function runTranslation(
    mode: TranslationRunMode = "resume",
    options: { blockIds?: string[]; skipConfirm?: boolean; priorityBlockId?: string } = {},
  ) {
    if (!currentChapter || !hasCredentials("translating")) return;
    if (
      mode === "retranslate" && !options.skipConfirm &&
      !window.confirm(`Retranslate ${currentChapter.title ? `"${currentChapter.title}"` : "this chapter"}? The current translation is discarded first, then every block is sent to the model again. Stopping partway leaves the chapter part-translated.`)
    ) return;

    const chapter = currentChapter;
    stoppedChaptersRef.current.delete(translationKey({ bookId, chapterId: chapter.chapterId, targetLanguage }));
    setError(null);
    markRunning(chapter.chapterId, true);
    markStopping(chapter.chapterId, false);
    const dossier = await ensureBookDossier(false);
    const glossaryEntries = await chapterGlossary(chapter.chapterId);
    try {
      await translationOrchestrator.translateChapter({
        bookId, chapterId: chapter.chapterId, blocks: chapter.blocks,
        ...translationOptions, dossier, glossaryEntries, mode,
        onlyBlockIds: options.blockIds, priorityBlockId: options.priorityBlockId,
      });
      if (!options.blockIds?.length) await translateNotesFor(chapter, glossaryEntries);
      await reloadChapter(chapter.chapterId);
    } catch (err) {
      const what = chapter.title ? `"${chapter.title}"` : "a chapter";
      setError(`Translating ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setNotesRemaining(chapter.chapterId, 0);
      markStopping(chapter.chapterId, false);
      markRunning(chapter.chapterId, false);
    }
  }

  async function translateNotesFor(chapter: ChapterRecord, glossaryEntries: GlossaryEntry[]) {
    const notes = collectChapterNotes({ chapter, chapterOfDocument: doc => chapterByDocument.get(doc) });
    if (!notes.length) return;
    const byChapter = new Map<string, NoteTarget[]>();
    for (const note of notes) byChapter.set(note.chapter.chapterId, [...(byChapter.get(note.chapter.chapterId) ?? []), note]);
    setNotesRemaining(chapter.chapterId, notes.length);
    try {
      for (const group of byChapter.values()) {
        await translateNoteBlocks(group[0].chapter, group.map(({ block, marker, backLinkTexts }) => ({
          blockId: block.blockId, marker, backLinkTexts,
        })), glossaryEntries);
      }
    } catch (err) {
      console.warn("Chapter notes could not be translated", err);
    } finally {
      setNotesRemaining(chapter.chapterId, 0);
    }
  }

  async function reviewBlock(blockId: string) {
    if (!currentChapter || reviewingBlock || !hasCredentials("reviewing a line")) return;
    const chapter = currentChapter;
    const block = chapter.blocks.find(b => b.blockId === blockId);
    const existing = segmentsByBlockId[blockId];
    if (!block || !existing?.translatedText.trim()) return;

    setError(null);
    setReviewingBlock({ chapterId: chapter.chapterId, blockId });
    try {
      const ordered = chapter.blocks.filter(b => b.translatable && b.sourceText.trim());
      const idx = ordered.findIndex(b => b.blockId === blockId);
      const contextBlocks: TranslationContextBlock[] = idx > 0
        ? ordered.slice(Math.max(0, idx - 3), idx).map(b => ({ sourceText: b.sourceText, translatedText: segmentsByBlockId[b.blockId]?.translatedText || undefined }))
        : [];
      const result = await translationAdapter.reviewBlock({
        ...connection, prompt, dossier: book?.dossier, glossaryEntries: await chapterGlossary(chapter.chapterId),
        block: { blockId: block.blockId, kind: block.kind, sourceText: block.sourceText },
        currentTranslation: existing.translatedText, contextBlocks,
        signal: new AbortController().signal, timeoutMs: 120_000,
      });
      if (result.changed) {
        const revised: TranslationSegmentRecord = {
          ...existing, translatedText: result.translatedText, model, promptHash,
          status: "completed", error: undefined, updatedAt: new Date().toISOString(),
        };
        await translationRepository.saveSegments([revised]);
        setChapterSegments(chapter.chapterId, cur => ({ ...cur, [blockId]: revised }));
      }
      setReviewNotes(cur => ({ ...cur, [blockId]: { suggestions: result.suggestions, changed: result.changed, previousText: result.changed ? existing.translatedText : cur[blockId]?.previousText } }));
    } catch (err) { setError(err instanceof Error ? err.message : "Reviewing this line failed."); }
    finally { setReviewingBlock(null); }
  }

  async function revertReview(blockId: string) {
    const note = reviewNotes[blockId], existing = segmentsByBlockId[blockId];
    if (!note?.previousText || !existing || reviewingBlock) return;
    const restored: TranslationSegmentRecord = { ...existing, translatedText: note.previousText, updatedAt: new Date().toISOString() };
    await translationRepository.saveSegments([restored]);
    if (currentChapter) setChapterSegments(currentChapter.chapterId, cur => ({ ...cur, [blockId]: restored }));
    setReviewNotes(({ [blockId]: _, ...rest }) => rest);
  }

  async function stopTranslation() {
    if (!jobId || !currentChapter) return;
    const chapter = currentChapter;
    stoppedChaptersRef.current.add(jobId);
    dossierAbortRef.current?.abort();
    markStopping(chapter.chapterId, true); markRunning(chapter.chapterId, false);
    const cancelled: TranslationJobRecord = {
      id: jobId, bookId, chapterId: chapter.chapterId, targetLanguage, model, promptHash,
      totalBatches: job?.totalBatches ?? 0, completedBatches: job?.completedBatches ?? 0,
      totalBlocks: job?.totalBlocks ?? totalBlocks, completedBlocks: job?.completedBlocks ?? 0,
      failedBlocks: job?.failedBlocks ?? failedCount, activeBatchIndex: job?.activeBatchIndex ?? 0,
      status: "cancelled", lastError: undefined, updatedAt: new Date().toISOString(),
    };
    setJob(toSnapshot(cancelled));
    try {
      await translationRepository.saveJob(cancelled);
      await translationOrchestrator.cancel(jobId);
      await reloadChapter(chapter.chapterId);
    } finally { markStopping(chapter.chapterId, false); }
  }

  async function lookUpNoteTranslation(noteChapterId: string, blockId: string, marker: string, backLinkTexts: string[]) {
    const translated = noteChapterId === currentChapter?.chapterId
      ? segmentsByBlockId[blockId]?.translatedText
      : (await translationRepository.getSegments({ bookId, chapterId: noteChapterId, targetLanguage })).find(s => s.blockId === blockId)?.translatedText;
    return translated ? noteBodyText(translated, marker, backLinkTexts) : undefined;
  }

  async function translateNoteBlocks(chapter: ChapterRecord, notes: Pick<NoteDraft, "blockId" | "marker" | "backLinkTexts">[], glossaryEntries: GlossaryEntry[]) {
    const byId = new Map(notes.map(n => [n.blockId, n]));
    await translationOrchestrator.translateChapter({
      ...translationOptions, bookId, chapterId: chapter.chapterId, glossaryEntries, mode: "resume",
      onlyBlockIds: notes.map(n => n.blockId),
      blocks: chapter.blocks.map(b => {
        const note = byId.get(b.blockId);
        return note ? { ...b, sourceText: noteBodyText(b.sourceText, note.marker, note.backLinkTexts) } : b;
      }),
    });
  }

  async function handleInternalLink(link: ActivatedLink) {
    if (!currentChapter) return;
    const note = findNote({
      href: link.href, sourceDocument: documentOfBlock(link.block) || currentChapter.href,
      linkText: link.text, chapterOfDocument: doc => chapterByDocument.get(doc),
    });
    if (note) {
      if (noteDraft?.chapterId === note.chapter.chapterId && noteDraft?.blockId === note.block.blockId) {
        setNoteDraft(null);
        return;
      }
      setNoteDraft({
        marker: note.marker, sourceText: noteBodyText(note.block.sourceText, note.marker, note.backLinkTexts),
        translatedText: await lookUpNoteTranslation(note.chapter.chapterId, note.block.blockId, note.marker, note.backLinkTexts),
        chapterId: note.chapter.chapterId, blockId: note.block.blockId, backLinkTexts: note.backLinkTexts, ...link.at,
      });
      return;
    }
    const [pathPart, rawFragment = ""] = link.href.split("#", 2);
    let fragment = rawFragment;
    if (rawFragment) try { fragment = decodeURIComponent(rawFragment); } catch {}
    const resolvedHref = pathPart ? resolvePath(documentOfBlock(link.block) || currentChapter.href, pathPart) : currentChapter.href;
    const dest = chapterByDocument.get(stripFragment(resolvedHref));
    if (!dest) return;
    if (dest.chapterId === currentChapter.chapterId) {
      if (!fragment) return;
      if (isPaged && pagedStageRef.current) {
        const node = findFragment(pagedStageRef.current, fragment);
        if (node) goToPage(pageOfElement(pagedStageRef.current, node, stepWidth, totalPages));
      } else if (scrollRef.current) {
        const target = findFragment(scrollRef.current, fragment);
        if (target) positionReader(scrollRef.current, target, 0);
      }
      return;
    }
    startTransition(() => {
      navigate(`/reader/${bookId}/${encodeURIComponent(dest.chapterId)}${fragment ? `#${encodeURIComponent(fragment)}` : ""}`);
    });
  }

  async function translateNote(draft: NoteDraft) {
    const chapter = chapters.find(c => c.chapterId === draft.chapterId);
    if (!chapter || noteTranslating || !hasCredentials("translating")) return;
    setNoteTranslating(true);
    try {
      await translateNoteBlocks(chapter, [draft], await chapterGlossary(chapter.chapterId));
      const translatedText = await lookUpNoteTranslation(draft.chapterId, draft.blockId, draft.marker, draft.backLinkTexts);
      setNoteDraft(cur => cur?.blockId === draft.blockId ? { ...cur, translatedText } : cur);
      if (draft.chapterId === currentChapter?.chapterId) await reloadChapter(draft.chapterId);
    } finally {
      setNoteTranslating(false);
    }
  }

  const loadTerms = () => glossaryRepository.listBookEntries(bookId, targetLanguage);
  const saveTerm = async (entry: GlossaryEntry) => {
    const lang = entry.targetLanguage ?? targetLanguage;
    const id = glossaryEntryId(entry.scope, entry.sourceTerm, entry.bookId, lang);
    await glossaryRepository.saveEntry({ ...entry, targetLanguage: lang, id, chapterId: undefined });
    if (entry.id !== id) await glossaryRepository.deleteEntry(entry.id);
  };
  const updateTerm = async (entry: GlossaryEntry) => { await saveTerm(entry); setBookTerms(await loadTerms()); };
  const resolveContradiction = async (contradiction: TermContradiction, targetTerm: string) => {
    if (!targetTerm) return;
    for (const entry of contradiction.entries) {
      await saveTerm({ ...entry, targetTerm: alignContradictionTarget(entry.targetTerm, targetTerm), status: "confirmed" });
    }
    setBookTerms(await loadTerms());
  };

  const fixConflict = async (conflict: GlossaryConflict) => {
    if (!currentChapter || !conflict.blockIds.length) return;
    const cid = currentChapter.chapterId;
    setFixingTerm({ chapterId: cid, sourceTerm: conflict.sourceTerm });
    try { await runTranslation("retranslate", { blockIds: conflict.blockIds, skipConfirm: true }); }
    finally { setFixingTerm(cur => cur?.chapterId === cid && cur.sourceTerm === conflict.sourceTerm ? null : cur); }
  };

  function handleSourceSelection() {
    const selection = window.getSelection();
    const sourceTerm = selection?.toString().trim() ?? "";
    if (!sourceTerm || sourceTerm.length > 60 || !selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!range.startContainer.parentElement?.closest(".source-pane")) return;
    const rect = range.getBoundingClientRect();
    const existing = bookTerms.find(e => e.sourceTerm.toLowerCase() === sourceTerm.toLowerCase());
    setTermDraft({
      sourceTerm,
      targetTerm: existing?.targetTerm ?? guessTargetTermInContext(sourceTerm, currentChapter, segmentsByBlockId) ?? "",
      x: Math.max(12, Math.min(window.innerWidth - 340, rect.left)),
      y: rect.bottom + 8,
    });
  }

  const menuItem = (label: string, disabled: boolean, run: () => void, count = 0) => (
    <button className="reader-overflow-item" type="button" role="menuitem" disabled={disabled}
      onClick={() => { setOverflowOpen(false); run(); }}>
      {label}{count ? <span className="fig muted">{count}</span> : null}
    </button>
  );

  const blockActionsRef = useRef({ handleInternalLink, runTranslation, reviewBlock, revertReview, ensureLookahead });
  blockActionsRef.current = { handleInternalLink, runTranslation, reviewBlock, revertReview, ensureLookahead };
  const onLinkActivate = useCallback((link: ActivatedLink) => blockActionsRef.current.handleInternalLink(link), []);
  const onRetryBlock = useCallback((id: string) => void blockActionsRef.current.runTranslation("retranslate", { blockIds: [id], skipConfirm: true }), []);
  const onReviewBlock = useCallback((id: string) => void blockActionsRef.current.reviewBlock(id), []);
  const onDismissReview = useCallback((id: string) => setReviewNotes(({ [id]: _, ...rest }) => rest), []);
  const onRevertReview = useCallback((id: string) => void blockActionsRef.current.revertReview(id), []);

  if (bootLoading) return <div className="reader-notice">Loading reader…</div>;
  if (error && !currentChapter) {
    return <div className="reader-notice"><p>{error}</p><Link className="button" to="/library">Back to library</Link></div>;
  }

  return (
    <>
      <header
        className={controlsVisible ? "reader-header-flat controls-visible" : "reader-header-flat"}
        onMouseEnter={() => setHeaderHovered(true)}
        onMouseLeave={() => setHeaderHovered(false)}
      >
        <div className="reader-bar">
          <div className="reader-bar-left">
            <div className="reader-pill">
              <Link className="pill-button" to="/library" aria-label="Back to library" title="Library">
                <Icon name="chevron-left" size={16} />
              </Link>
              <button
                className="pill-button" type="button" onClick={() => setContentsOpen(true)}
                aria-haspopup="dialog" aria-label="Contents" title="Contents"
              >
                <Icon name="menu" size={15} />
              </button>
            </div>
          </div>
          <div className="reader-bar-centre">
            <button
              className="reader-title-trigger" type="button"
              onClick={() => setContentsOpen(true)} aria-haspopup="dialog"
            >
              {book?.title ?? "Reader"}
            </button>
          </div>
          <div className="reader-bar-right">
            {activeStatus && <span className="fig reader-status-figure" aria-live="polite">{activeStatus}</span>}
            <div className="reader-pill">
              {book && (
                <button
                  className={translationEnabled ? "pill-button active" : "pill-button"}
                  type="button"
                  onClick={() => void setBookTranslationEnabled(!translationEnabled)}
                  aria-pressed={translationEnabled}
                  aria-label={translationEnabled ? "Disable translation for this book" : "Enable translation for this book"}
                  title={translationEnabled ? "Translation on (click to pause)" : "Enable translation"}
                >
                  <Icon name="languages" size={15} />
                </button>
              )}
              <button
                className={sidebarOpen ? "pill-button overflow-trigger active" : "pill-button overflow-trigger"}
                type="button"
                onClick={() => setSidebarOpen(c => !c)}
                aria-expanded={sidebarOpen}
                aria-haspopup="dialog"
                aria-label="Book terms"
                title="Book terms"
              >
                <Icon name="book-open-text" size={15} />
                {attentionCount > 0 && <span className="overflow-dot" aria-hidden="true" />}
              </button>
              <div className="reader-overflow reader-appearance-wrap">
                <button
                  className={appearanceOpen ? "pill-button aa-pill active" : "pill-button aa-pill"}
                  type="button" onClick={() => setAppearanceOpen(c => !c)}
                  aria-expanded={appearanceOpen} aria-haspopup="dialog" aria-label="Appearance" title="Appearance"
                >
                  Aa
                </button>
                {appearanceOpen && (
                  <ReaderAppearancePopover
                    settings={settings}
                    onChange={patch => void saveSettings({ ...settings, ...patch })}
                    onClose={() => setAppearanceOpen(false)}
                  />
                )}
              </div>
              <div className="reader-overflow" ref={overflowRef}>
                <button
                  className="pill-button overflow-trigger" type="button" onClick={() => setOverflowOpen(c => !c)}
                  aria-expanded={overflowOpen} aria-haspopup="menu" aria-label="More actions" title="More"
                >
                  <Icon name="more-horizontal" size={16} strokeWidth={2} />
                </button>
                {overflowOpen && (
                  <div className="reader-overflow-menu" role="menu">
                    {!translationBusy && translationEnabled && translatedCount < totalBlocks && (
                      menuItem("Translate full chapter", !currentChapter, () => void runTranslation("resume", { priorityBlockId: visibleBlockIdRef.current }))
                    )}
                    {menuItem("Retranslate chapter", !canRetranslate, () => void runTranslation("retranslate"))}
                    {failedCount > 0 && menuItem("Retry failed", translationBusy, () => void runTranslation("retryFailed"), failedCount)}
                    {menuItem("Rebuild book dossier", dossierBusy || translationBusy, () => void ensureBookDossier(true))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </header>

      <div className="reader-page">
        <section className="reader-main">
          {((job?.status !== "cancelled" && job?.lastError) || error) && (
            <div className="reader-inline-status">
              {job?.status !== "cancelled" && job?.lastError && <span className="muted">{job.lastError}</span>}
              {error && <span className="muted">{error}</span>}
            </div>
          )}
          {isPaged ? (
            <div
              className="reader-paged-viewport"
              onMouseUp={handleSourceSelection}
              onMouseDown={() => setTermDraft(null)}
              onWheel={e => {
                const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
                if (Math.abs(delta) < 15) return;
                const now = Date.now();
                if (now - wheelCooldownRef.current < 420) return;
                wheelCooldownRef.current = now;
                goToPage(delta > 0 ? pageIndex + 1 : pageIndex - 1);
              }}
            >
              <button
                className="paged-edge prev" type="button"
                aria-label="Previous page" title="Previous page"
                disabled={pageIndex === 0 && !previousChapter}
                onClick={() => goToPage(pageIndex - 1)}
              >
                <Icon name="chevron-left" size={20} />
              </button>
              <div className="reader-paged-deck" ref={pagedDeckRef}>
                {pagedSlots.map(({ chapter, role }) => (
                  <PagedChapterSlot
                    key={chapter.chapterId}
                    chapter={chapter}
                    role={role}
                    bookLanguage={book?.language}
                    segmentsByBlockId={segmentsByChapter[chapter.chapterId] ?? EMPTY_SEGMENTS}
                    translating={role === "current" && translationBusy}
                    readingMode={readingMode}
                    useBookFont={isBookFontFamily(settings.fontFamily)}
                    stageWidth={stageBox.width}
                    stageHeight={stageBox.height}
                    colWidth={colWidth}
                    colGap={colGap}
                    stepWidth={stepWidth}
                    pageIndex={role === "current" ? pageIndex : 0}
                    onMeasurePages={handleMeasurePages}
                    stageRef={role === "current" ? setActiveStageRef : undefined}
                    onLinkActivate={onLinkActivate}
                    onRetryBlock={onRetryBlock}
                    reviewingBlockId={reviewingBlock?.chapterId === chapter.chapterId ? reviewingBlock.blockId : undefined}
                    reviewBusy={reviewingBlock?.chapterId === chapter.chapterId}
                    reviewNotes={reviewNotes}
                    onReviewBlock={onReviewBlock}
                    onDismissReview={onDismissReview}
                    onRevertReview={onRevertReview}
                  />
                ))}
              </div>
              <button
                className="paged-edge next" type="button"
                aria-label="Next page" title="Next page"
                disabled={pageIndex >= totalPages - 1 && !nextChapter}
                onClick={() => goToPage(pageIndex + 1)}
              >
                <Icon name="chevron-right" size={20} />
              </button>
              <div className="reader-paged-footer">
                <span className="reader-paged-chapter">{currentChapter?.title}</span>
                <span className="fig">{bookProgress.current} / {bookProgress.total} · {bookProgress.percent}%</span>
              </div>
            </div>
          ) : (
            <div className="reader-scroll" ref={scrollRef} onMouseUp={handleSourceSelection} onMouseDown={() => setTermDraft(null)}>
              <div className="reader-grid">
                <style>{currentChapter?.styleText ?? ""}</style>
                <style>{currentChapter ? buildReaderTypographyOverrides(currentChapter.chapterId, isBookFontFamily(settings.fontFamily)) : ""}</style>
                {currentChapter?.blocks.map(block => (
                  <ReaderBlock
                    key={block.blockId} block={block} chapterScopeId={currentChapter.chapterId}
                    bodyClassName={currentChapter.bodyClassName} bodyDir={currentChapter.bodyDir}
                    bodyLang={currentChapter.bodyLang ?? book?.language} translation={segmentsByBlockId[block.blockId]}
                    translating={translationBusy} readingMode={readingMode}
                    onLinkActivate={onLinkActivate} onRetryBlock={onRetryBlock}
                    reviewing={reviewingBlock?.blockId === block.blockId}
                    reviewBusy={reviewingBlock?.chapterId === currentChapter.chapterId}
                    reviewNote={reviewNotes[block.blockId]} onReviewBlock={onReviewBlock}
                    onDismissReview={onDismissReview} onRevertReview={onRevertReview}
                  />
                ))}
                {chapterLoading && !currentChapter?.blocks.length && <p className="muted">Loading chapter…</p>}
              </div>
            </div>
          )}
        </section>

        {sidebarOpen && (
          <>
            <div className="terms-backdrop" onMouseDown={() => setSidebarOpen(false)} aria-hidden="true" />
            <aside id="reader-sidebar" className="terms-drawer" role="dialog" aria-label="Book terms">
              <TermsPanel
                terms={chapterTerms}
                dossier={book?.dossier?.targetLanguage === targetLanguage ? book.dossier : undefined}
                dossierBusy={dossierBusy}
                conflicts={glossaryConflicts} contradictions={termContradictions}
                fixingTerm={fixingTerm && fixingTerm.chapterId === currentChapter?.chapterId ? fixingTerm.sourceTerm : undefined}
                onRetarget={(entry, targetTerm) => void updateTerm({ ...entry, targetTerm, status: "confirmed" })}
                onPinDossierTerm={(sourceTerm, targetTerm) => void updateTerm(createTermEntry({
                  sourceTerm, targetTerm, bookId, targetLanguage, status: "confirmed", origin: "manual", now: new Date().toISOString(),
                }))}
                onSetStatus={(entry, status) => void updateTerm({ ...entry, status })}
                onFixConflict={fixConflict}
                onResolveContradiction={resolveContradiction}
                onClose={() => setSidebarOpen(false)}
              />
            </aside>
          </>
        )}

        {noteDraft && (
          <NotePopover
            draft={noteDraft} translating={noteTranslating} sourceOnly={readingMode === "source-focus"}
            onTranslate={translateNote} onDismiss={() => setNoteDraft(null)}
          />
        )}
        {termDraft && (
          <TermPopover
            draft={termDraft} onDismiss={() => setTermDraft(null)}
            onConfirm={(sourceTerm, targetTerm) => {
              setTermDraft(null);
              void updateTerm(createTermEntry({ sourceTerm, targetTerm, bookId, targetLanguage, status: "confirmed", origin: "selection", now: new Date().toISOString() }));
            }}
          />
        )}
        {contentsOpen && (
          <ContentsOverlay
            chapters={chapters} toc={book?.toc} currentChapterId={currentChapter?.chapterId} chapterStates={chapterStates}
            onSelect={(id, fragment) => { setContentsOpen(false); navigateChapter(id, fragment); }}
            onClose={() => setContentsOpen(false)}
          />
        )}
      </div>
    </>
  );
}

function segmentsEqual(
  a: Record<string, TranslationSegmentRecord>,
  b: Record<string, TranslationSegmentRecord>,
): boolean {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const k of keysA) {
    const sa = a[k], sb = b[k];
    if (!sb || sa.updatedAt !== sb.updatedAt || sa.translatedText !== sb.translatedText || sa.status !== sb.status) return false;
  }
  return true;
}

function pageOfElement(stage: HTMLElement, el: HTMLElement, stepWidth: number, totalPages: number): number {
  const relLeft = el.getBoundingClientRect().left - stage.getBoundingClientRect().left + stage.scrollLeft;
  return Math.max(0, Math.min(totalPages - 1, Math.floor((relLeft + 2) / stepWidth)));
}

function findFirstVisiblePagedBlockId(stage: HTMLElement): string | undefined {
  const stageRect = stage.getBoundingClientRect();
  const leftEdge = stageRect.left + 4;
  const rows = stage.querySelectorAll<HTMLElement>(".reader-row[data-block-id]");
  let spilling: string | undefined;
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (rect.left >= leftEdge - 8 && rect.left < stageRect.right - 4) return row.dataset.blockId;
    if (!spilling && rect.right > leftEdge) spilling = row.dataset.blockId;
  }
  return spilling ?? rows.item(0)?.dataset.blockId;
}

function findTopVisibleRow(container: HTMLDivElement, rows: NodeListOf<HTMLElement>): HTMLElement | null {
  const vp = viewportOf(container);
  const top = vp === document.documentElement ? 0 : vp.getBoundingClientRect().top;
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (rows[mid].getBoundingClientRect().top <= top + 24) low = mid + 1; else high = mid;
  }
  return rows.item(Math.max(0, low - 1));
}

async function persistProgress(
  currentChapter: ChapterRecord, container: HTMLDivElement, rows: NodeListOf<HTMLElement>,
  progressRepository: ReaderProgressRepository,
) {
  const current = findTopVisibleRow(container, rows);
  if (!current) return;
  const vp = viewportOf(container);
  const top = vp === document.documentElement ? 0 : vp.getBoundingClientRect().top;
  await progressRepository.saveProgress({
    bookId: currentChapter.bookId, chapterId: currentChapter.chapterId,
    blockId: current.dataset.blockId ?? currentChapter.blocks[0]?.blockId ?? "",
    intraBlockOffset: top - current.getBoundingClientRect().top,
    updatedAt: new Date().toISOString(),
  });
}

function collectDossierSample(chapters: ChapterRecord[]): string {
  const opener = findOpeningChapter(chapters);
  const startIdx = opener ? Math.max(0, chapters.findIndex(c => c.chapterId === opener.chapterId)) : 0;
  const parts: string[] = [];
  let chars = 0;
  for (const chapter of chapters.slice(startIdx, startIdx + 6)) {
    const text = chapter.blocks.filter(b => b.translatable && b.sourceText.trim()).map(b => b.sourceText.trim()).join("\n");
    if (!text) continue;
    const header = chapter.title ? `## ${chapter.title}\n` : "";
    const remaining = 12_000 - chars;
    if (remaining <= 0) break;
    parts.push((header + text).slice(0, remaining));
    chars += header.length + text.length;
  }
  return parts.join("\n\n").trim();
}

function statusReadout(i: {
  dossierBusy: boolean; status?: TranslationProgressSnapshot["status"]; phase?: TranslationBatchPhase;
  stopping: boolean; notesRemaining: number; completedBlocks: number; totalBlocks: number;
}): string {
  if (i.stopping) return "Stopping…";
  if (i.dossierBusy) return "Analyzing book…";
  if (i.status === "running") return `${PHASE_VERB[i.phase ?? "translate"]} ${i.completedBlocks}/${i.totalBlocks}`;
  if (i.notesRemaining) return `Notes ${i.notesRemaining}`;
  return "";
}

function positionReader(container: HTMLElement, node: HTMLElement, offset: number, settled?: () => void) {
  const vp = viewportOf(container);
  const controller = new AbortController();
  let frame = 0, stable = 0, attempts = 0;
  const finish = () => { cancelAnimationFrame(frame); controller.abort(); settled?.(); };
  function align() {
    if (!node.isConnected) return finish();
    const vpTop = vp === document.documentElement ? 0 : vp.getBoundingClientRect().top;
    const nodeOffset = node.getBoundingClientRect().top - vpTop + vp.scrollTop;
    const desired = Math.max(0, Math.min(vp.scrollHeight - vp.clientHeight, nodeOffset + offset - 20));
    if (Math.abs(desired - vp.scrollTop) > 1) { vp.scrollTop = desired; stable = 0; } else stable++;
    if (stable >= 2 || ++attempts >= 10) finish();
    else frame = requestAnimationFrame(align);
  }
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    window.addEventListener(type, finish, { passive: true, signal: controller.signal });
  }
  frame = requestAnimationFrame(align);
  return finish;
}
