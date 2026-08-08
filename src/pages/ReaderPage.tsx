import { startTransition, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import type {
  BookEntityAnalysisRecord,
  BookRecord,
  ChapterRecord,
  GlossaryEntry,
  ProgressRecord,
  TranslationJobRecord,
  TranslationProgressSnapshot,
  TranslationRunMode,
  TranslationSegmentRecord,
} from "../app/types";
import { useAppContext } from "../app/AppContext";
import { ReaderBlock } from "../components/ReaderBlock";
import { TermsPanel } from "../components/TermsPanel";
import { TermPopover, type TermDraft } from "../components/TermPopover";
import { ContentsOverlay } from "../components/ContentsOverlay";
import {
  createTermEntry,
  detectGlossaryConflicts,
  detectTermContradictions,
  glossaryEntryId,
  guessTargetTermInContext,
  selectForChapter,
  type GlossaryConflict,
} from "../services/glossary";
import { BookEntityAnalyzer } from "../services/entityAnalysis";
import { PARSER_VERSION } from "../services/epub";
import { resolvePath, sha256Hex, translationKey } from "../services/utils";
import type { ReaderProgressRepository } from "../storage/repositories";

const bookEntityAnalyzer = new BookEntityAnalyzer();
const SIDEBAR_PREFERENCE_KEY = "duoreader:reader-sidebar-open";

export function ReaderPage() {
  const { bookId = "", chapterId = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const {
    settings,
    libraryRepository,
    glossaryRepository,
    bookEntityAnalysisRepository,
    progressRepository,
    translationRepository,
    translationOrchestrator,
    epubIngestService,
  } = useAppContext();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  // Saving is held off until the chapter has been positioned, so the momentary
  // top-of-chapter a fresh render starts at cannot overwrite where you were.
  const restorePendingRef = useRef(true);
  const [book, setBook] = useState<BookRecord | null>(null);
  const [chapters, setChapters] = useState<ChapterRecord[]>([]);
  const [currentChapter, setCurrentChapter] = useState<ChapterRecord | null>(null);
  const [segmentsByBlockId, setSegmentsByBlockId] = useState<Record<string, TranslationSegmentRecord>>({});
  const [job, setJob] = useState<TranslationProgressSnapshot | null>(null);
  const [bootLoading, setBootLoading] = useState(true);
  const [chapterLoading, setChapterLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [promptHash, setPromptHash] = useState("");
  const [activeSentenceId, setActiveSentenceId] = useState<string | undefined>();
  const [bookTerms, setBookTerms] = useState<GlossaryEntry[]>([]);
  const [bookAnalysis, setBookAnalysis] = useState<BookEntityAnalysisRecord | null>(null);
  const [analysisBusy, setAnalysisBusy] = useState(false);
  const [termDraft, setTermDraft] = useState<TermDraft | null>(null);
  const [fixingTerm, setFixingTerm] = useState<string | undefined>();
  const [termFilter, setTermFilter] = useState("");
  const [contentsOpen, setContentsOpen] = useState(false);
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => readSidebarPreference());
  const [headerHidden, setHeaderHidden] = useState(false);
  const [translationRequested, setTranslationRequested] = useState(false);
  const [translationStopping, setTranslationStopping] = useState(false);
  /**
   * Where to jump once the chapter is loaded. State rather than a ref because
   * the position is read from IndexedDB: a ref written inside that await is
   * still empty when the layout effect runs, so every fresh open of a book
   * started at the top. Carrying the chapter id makes a late answer for the
   * chapter you just left impossible to act on.
   */
  const [restoreTarget, setRestoreTarget] = useState<{
    chapterId: string;
    progress: ProgressRecord | null;
  } | null>(null);

  const currentIndex = chapters.findIndex((chapter) => chapter.chapterId === currentChapter?.chapterId);
  const previousChapter = currentIndex > 0 ? chapters[currentIndex - 1] : undefined;
  const nextChapter = currentIndex >= 0 ? chapters[currentIndex + 1] : undefined;
  const failedCount = Object.values(segmentsByBlockId).filter((segment) => segment.status === "failed").length;
  const translatedCount = Object.values(segmentsByBlockId).filter(
    (segment) => segment.status === "completed" && !!segment.translatedText,
  ).length;
  const totalTranslatableBlocks = currentChapter?.blocks.filter((block) => block.translatable).length ?? 0;
  const translationBusy = job?.status === "running" || translationRequested || translationStopping;
  const canRetranslate = translatedCount > 0 && !translationBusy;
  // Proposals from other chapters are not this chapter's business.
  const chapterTerms = selectForChapter(bookTerms, currentChapter?.chapterId);
  const glossaryConflicts = detectGlossaryConflicts(chapterTerms, currentChapter, segmentsByBlockId);
  const termContradictions = detectTermContradictions(chapterTerms);

  useEffect(() => {
    setHeaderSlot(document.getElementById("reader-header-slot"));
  }, []);

  useEffect(() => {
    document.body.dataset.readerHeader = headerHidden ? "hidden" : "visible";
    return () => {
      delete document.body.dataset.readerHeader;
    };
  }, [headerHidden]);

  useEffect(() => {
    writeSidebarPreference(sidebarOpen);
  }, [sidebarOpen]);

  useEffect(() => {
    let cancelled = false;
    void sha256Hex(settings.prompt).then((value) => {
      if (!cancelled) {
        setPromptHash(value.slice(0, 16));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [settings.prompt]);

  useEffect(() => {
    let cancelled = false;
    setBootLoading(true);
    void (async () => {
      try {
        const [nextBook, nextChapters] = await Promise.all([
          libraryRepository.getBook(bookId),
          libraryRepository.getChapters(bookId),
        ]);

        if (cancelled) {
          return;
        }

        if (!nextBook || !nextChapters.length) {
          setError("Book not found.");
          setBook(null);
          setChapters([]);
          setCurrentChapter(null);
          return;
        }

        const requiresRefresh = nextChapters.some(
          (chapter) =>
            !chapter.styleText ||
            (chapter.parserVersion ?? 0) < PARSER_VERSION ||
            chapter.blocks.some((block) => !block.tagName),
        );

        if (requiresRefresh) {
          const reparsed = await epubIngestService.ingest(
            new File([nextBook.fileBlob], nextBook.fileName, { type: "application/epub+zip" }),
          );
          const refreshedBook = {
            ...nextBook,
            ...reparsed.book,
            createdAt: nextBook.createdAt,
            updatedAt: new Date().toISOString(),
          };
          await libraryRepository.saveBook(refreshedBook);
          await libraryRepository.saveChapters(reparsed.chapters);
          setBook(refreshedBook);
          setChapters(reparsed.chapters);
        } else {
          setBook(nextBook);
          setChapters(nextChapters);
        }
        setError(null);
      } catch (loadError) {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "Failed to load reader.");
        }
      } finally {
        if (!cancelled) {
          setBootLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bookId, epubIngestService, libraryRepository]);

  useEffect(() => {
    if (!chapters.length) {
      return;
    }

    const desiredChapter = chapters.find((chapter) => chapter.chapterId === chapterId) ?? chapters[0];
    setCurrentChapter(desiredChapter);
    setActiveSentenceId(undefined);

    if (desiredChapter.chapterId !== chapterId) {
      navigate(`/reader/${bookId}/${encodeURIComponent(desiredChapter.chapterId)}`, { replace: true });
    }
  }, [bookId, chapterId, chapters, navigate]);

  useEffect(() => {
    let cancelled = false;
    if (!bookId) {
      setBookTerms([]);
      setResolvedGlossaryEntries([]);
      setBookAnalysis(null);
      return;
    }
    void loadTerms().then((loaded) => {
      if (!cancelled) {
        setBookTerms(loaded.bookTerms);
        setBookAnalysis(loaded.analysis);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [bookEntityAnalysisRepository, bookId, glossaryRepository, settings.model, settings.targetLanguage]);

  useEffect(() => {
    if (!currentChapter || !promptHash) {
      setSegmentsByBlockId({});
      setJob(null);
      return;
    }

    let cancelled = false;
    setChapterLoading(true);
    void (async () => {
      try {
        const [progress, segments, translationJob] = await Promise.all([
          progressRepository.getProgress(bookId),
          translationRepository.getSegments({
            bookId,
            chapterId: currentChapter.chapterId,
            targetLanguage: settings.targetLanguage,
            model: settings.model,
            promptHash,
          }),
          translationRepository.getJob({
            bookId,
            chapterId: currentChapter.chapterId,
            targetLanguage: settings.targetLanguage,
            model: settings.model,
            promptHash,
          }),
        ]);

        if (cancelled) {
          return;
        }

        // Set together with the segments so the jump happens in the commit that
        // paints them: a block's height changes once its translation is there.
        setRestoreTarget({
          chapterId: currentChapter.chapterId,
          progress: progress?.chapterId === currentChapter.chapterId ? progress : null,
        });
        setSegmentsByBlockId(Object.fromEntries(segments.map((segment) => [segment.blockId, segment])));
        setJob(translationJob ? toSnapshot(translationJob) : null);
        setError(null);
      } catch (loadError) {
        if (!cancelled) {
          setError(loadError instanceof Error ? loadError.message : "Failed to load chapter.");
        }
      } finally {
        if (!cancelled) {
          setChapterLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    bookId,
    currentChapter,
    progressRepository,
    promptHash,
    settings.model,
    settings.targetLanguage,
    translationRepository,
  ]);

  /** A new chapter starts at the top until we know where it should sit. */
  useLayoutEffect(() => {
    if (!currentChapter || !scrollRef.current) {
      return;
    }

    restorePendingRef.current = true;
    lastScrollTopRef.current = 0;
    setHeaderHidden(false);
    scrollRef.current.scrollTo({ top: 0 });
  }, [currentChapter]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    // A target for a different chapter is an answer that arrived too late.
    if (!container || !currentChapter || restoreTarget?.chapterId !== currentChapter.chapterId) {
      return;
    }

    const settle = (): void => {
      restorePendingRef.current = false;
    };

    const fragment = decodeFragment(location.hash);
    if (fragment) {
      requestAnimationFrame(() => {
        scrollToFragment(container, fragment);
        settle();
      });
      return;
    }

    const progress = restoreTarget.progress;
    const node = progress
      ? container.querySelector<HTMLElement>(`[data-block-id="${cssEscape(progress.blockId)}"]`)
      : null;
    if (!progress || !node) {
      settle();
      return;
    }

    requestAnimationFrame(() => {
      container.scrollTo({ top: Math.max(0, offsetWithin(container, node) + progress.intraBlockOffset - 20) });
      settle();
    });
  }, [currentChapter, location.hash, restoreTarget]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || !currentChapter) {
      return;
    }

    const handleScroll = () => {
      const nextTop = container.scrollTop;
      const delta = nextTop - lastScrollTopRef.current;
      if (nextTop < 36) {
        setHeaderHidden(false);
      } else if (delta > 14) {
        setHeaderHidden(true);
      } else if (delta < -10) {
        setHeaderHidden(false);
      }
      lastScrollTopRef.current = nextTop;

      if (restorePendingRef.current) {
        return;
      }

      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }

      saveTimerRef.current = window.setTimeout(() => {
        void persistProgress(currentChapter, container, progressRepository);
      }, 180);
    };

    const handleBeforeUnload = () => {
      if (restorePendingRef.current) {
        return;
      }
      void persistProgress(currentChapter, container, progressRepository);
    };

    container.addEventListener("scroll", handleScroll, { passive: true });
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      container.removeEventListener("scroll", handleScroll);
      window.removeEventListener("beforeunload", handleBeforeUnload);
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, [currentChapter, progressRepository]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Arrow keys belong to the caret while a field has focus; without this,
      // moving the cursor inside a term or filter field jumps chapters.
      if (isTypingTarget(event.target)) {
        return;
      }
      if (event.key === "ArrowLeft" && previousChapter) {
        navigateChapter(previousChapter.chapterId);
      }
      if (event.key === "ArrowRight" && nextChapter) {
        navigateChapter(nextChapter.chapterId);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [nextChapter, previousChapter]);

  const jobId =
    currentChapter && promptHash
      ? translationKey({
          bookId,
          chapterId: currentChapter.chapterId,
          targetLanguage: settings.targetLanguage,
          model: settings.model,
          promptHash,
        })
      : "";

  // Follows the job rather than the run that started it, so leaving the reader
  // mid-translation and coming back reattaches to the progress still arriving.
  const subscribedChapterId = currentChapter?.chapterId;
  useEffect(() => {
    if (!jobId || !subscribedChapterId) {
      return;
    }

    const active = translationOrchestrator.getActiveJob(jobId);
    if (active) {
      setJob(active);
    }

    return translationOrchestrator.subscribe(jobId, ({ job: nextJob, segments }) => {
      setJob(nextJob);
      if (segments?.length) {
        setSegmentsByBlockId((current) => ({
          ...current,
          ...Object.fromEntries(segments.map((segment) => [segment.blockId, segment])),
        }));
      }
      if (nextJob.status !== "running") {
        // Settles any batch that landed while the chapter was still loading.
        void reloadChapterState(subscribedChapterId);
      }
    });
  }, [jobId, subscribedChapterId, translationOrchestrator]);

  function navigateChapter(nextChapterId: string): void {
    startTransition(() => {
      navigate(`/reader/${bookId}/${encodeURIComponent(nextChapterId)}`);
    });
  }

  async function runTranslation(
    mode: TranslationRunMode = "resume",
    options: { blockIds?: string[]; skipConfirm?: boolean } = {},
  ): Promise<void> {
    if (!currentChapter) {
      return;
    }
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before translating.");
      return;
    }
    if (
      mode === "retranslate" &&
      !options.skipConfirm &&
      !window.confirm(
        `Retranslate "${currentChapter.title}"? Every block is sent to the model again and the current translation is replaced as results arrive.`,
      )
    ) {
      return;
    }

    setError(null);
    setTranslationRequested(true);
    setTranslationStopping(false);

    // Terms are what keep names stable, so a translation earns them rather
    // than making the reader remember to scan first.
    if (mode !== "retranslate") {
      await scanCurrentChapter();
    }

    const glossaryEntries = selectForChapter(
      await glossaryRepository.listResolvedEntries(bookId, settings.targetLanguage),
      currentChapter.chapterId,
    );
    try {
      await translationOrchestrator.translateChapter({
        bookId,
        chapterId: currentChapter.chapterId,
        blocks: currentChapter.blocks,
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        targetLanguage: settings.targetLanguage,
        prompt: settings.prompt,
        promptHash,
        requestTimeoutMs: 120_000,
        glossaryEntries,
        mode,
        onlyBlockIds: options.blockIds,
      });
      await reloadChapterState(currentChapter.chapterId);
    } finally {
      setTranslationStopping(false);
      setTranslationRequested(false);
    }
  }

  async function stopTranslation(): Promise<void> {
    if (!jobId || !currentChapter || !promptHash) {
      return;
    }

    setTranslationStopping(true);
    setTranslationRequested(false);
    const cancelledJobRecord: TranslationJobRecord = {
      id: jobId,
      bookId,
      chapterId: currentChapter.chapterId,
      targetLanguage: settings.targetLanguage,
      model: settings.model,
      promptHash,
      totalBatches: job?.totalBatches ?? 0,
      completedBatches: job?.completedBatches ?? 0,
      totalBlocks: job?.totalBlocks ?? totalTranslatableBlocks,
      completedBlocks: job?.completedBlocks ?? 0,
      failedBlocks: job?.failedBlocks ?? failedCount,
      activeBatchIndex: job?.activeBatchIndex ?? 0,
      status: "cancelled",
      lastError: "Translation cancelled.",
      updatedAt: new Date().toISOString(),
    };
    setJob(toSnapshot(cancelledJobRecord));
    try {
      await translationRepository.saveJob(cancelledJobRecord);
      await translationOrchestrator.cancel(jobId);
      await reloadChapterState(currentChapter.chapterId);
    } finally {
      setTranslationStopping(false);
    }
  }

  function handleInternalLinkNavigation(rawHref: string): void {
    if (!currentChapter) {
      return;
    }

    const [pathPart, rawFragment = ""] = rawHref.split("#", 2);
    const fragment = decodeURIComponent(rawFragment);
    const resolvedHref = pathPart ? resolvePath(currentChapter.href, pathPart) : currentChapter.href;

    if (stripFragment(resolvedHref) === stripFragment(currentChapter.href)) {
      if (fragment) {
        scrollToFragment(scrollRef.current, fragment);
      }
      return;
    }

    const destinationChapter = chapters.find((chapter) => stripFragment(chapter.href) === stripFragment(resolvedHref));
    if (!destinationChapter) {
      return;
    }

    const nextPath = `/reader/${bookId}/${encodeURIComponent(destinationChapter.chapterId)}${fragment ? `#${encodeURIComponent(fragment)}` : ""}`;
    startTransition(() => {
      navigate(nextPath);
    });
  }

  async function loadTerms(): Promise<{
    bookTerms: GlossaryEntry[];
    analysis: BookEntityAnalysisRecord | null;
  }> {
    const [entries, analysis] = await Promise.all([
      glossaryRepository.listBookEntries(bookId, settings.targetLanguage),
      bookEntityAnalysisRepository.getAnalysis({
        bookId,
        targetLanguage: settings.targetLanguage,
        model: settings.model,
      }),
    ]);
    return { bookTerms: entries, analysis: analysis ?? null };
  }

  async function persistTerm(entry: GlossaryEntry): Promise<void> {
    // Entries predating language scoping carry no language and no language in
    // their key. Touching one adopts it into the language in effect and moves
    // it to the canonical key, so it stops leaking into other languages.
    const targetLanguage = entry.targetLanguage ?? settings.targetLanguage;
    const canonicalId = glossaryEntryId(entry.scope, entry.sourceTerm, entry.bookId, targetLanguage);
    // Every path here is the reader ruling on the term, which promotes it out
    // of the chapter that proposed it and into the book.
    await glossaryRepository.saveEntry({ ...entry, targetLanguage, id: canonicalId, chapterId: undefined });
    if (entry.id !== canonicalId) {
      await glossaryRepository.deleteEntry(entry.id);
    }

    const loaded = await loadTerms();
    setBookTerms(loaded.bookTerms);
  }

  /** Correcting a proposal is itself an act of confirming it. */
  async function retargetTerm(entry: GlossaryEntry, targetTerm: string): Promise<void> {
    await persistTerm({ ...entry, targetTerm, status: "confirmed" });
  }

  async function setTermStatus(entry: GlossaryEntry, status: GlossaryEntry["status"]): Promise<void> {
    await persistTerm({ ...entry, status });
  }

  /** Swaps in the overruled rendering, keeping the other so it stays reversible. */
  async function useAlternateTerm(entry: GlossaryEntry): Promise<void> {
    if (!entry.alternateTargetTerm) {
      return;
    }
    await persistTerm({
      ...entry,
      targetTerm: entry.alternateTargetTerm,
      alternateTargetTerm: entry.targetTerm,
      status: "confirmed",
    });
  }

  async function pinTerm(sourceTerm: string, targetTerm: string): Promise<void> {
    setTermDraft(null);
    await persistTerm(
      createTermEntry({
        sourceTerm,
        targetTerm,
        bookId,
        targetLanguage: settings.targetLanguage,
        status: "confirmed",
        origin: "selection",
        now: new Date().toISOString(),
      }),
    );
  }

  /**
   * Mines the chapter for terms. Runs before translating it, so its names are
   * settled before any of its text is sent.
   */
  async function scanCurrentChapter(force = false): Promise<void> {
    if (!currentChapter) {
      return;
    }
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before scanning.");
      return;
    }

    setAnalysisBusy(true);
    try {
      const analysis = await bookEntityAnalyzer.analyzeChapter({
        bookId,
        chapter: currentChapter,
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        targetLanguage: settings.targetLanguage,
        force,
      });
      const loaded = await loadTerms();
      setBookTerms(loaded.bookTerms);
      setBookAnalysis(analysis ?? loaded.analysis);
    } catch {
      // A chapter scan is an optimisation; never block the translation on it.
    } finally {
      setAnalysisBusy(false);
    }
  }

  /** Redoes only the blocks that ignored the agreed wording. */
  async function fixConflict(conflict: GlossaryConflict): Promise<void> {
    if (!currentChapter || !conflict.blockIds.length) {
      return;
    }

    setFixingTerm(conflict.sourceTerm);
    try {
      await runTranslation("retranslate", { blockIds: conflict.blockIds, skipConfirm: true });
    } finally {
      setFixingTerm(undefined);
    }
  }

  function handleSourceSelection(): void {
    const selection = window.getSelection();
    const sourceTerm = selection?.toString().trim() ?? "";
    if (!sourceTerm || sourceTerm.length > 60 || !selection?.rangeCount) {
      return;
    }

    const anchor = selection.getRangeAt(0).startContainer.parentElement;
    if (!anchor?.closest(".source-pane")) {
      return;
    }

    const rect = selection.getRangeAt(0).getBoundingClientRect();
    const existing = bookTerms.find(
      (entry) => entry.sourceTerm.toLowerCase() === sourceTerm.toLowerCase(),
    );
    setTermDraft({
      sourceTerm,
      targetTerm:
        existing?.targetTerm ??
        guessTargetTermInContext(sourceTerm, currentChapter, segmentsByBlockId) ??
        "",
      x: Math.max(12, Math.min(window.innerWidth - 340, rect.left)),
      y: rect.bottom + 8,
    });
  }

  async function reloadChapterState(targetChapterId: string): Promise<void> {
    const [segments, translationJob] = await Promise.all([
      translationRepository.getSegments({
        bookId,
        chapterId: targetChapterId,
        targetLanguage: settings.targetLanguage,
        model: settings.model,
        promptHash,
      }),
      translationRepository.getJob({
        bookId,
        chapterId: targetChapterId,
        targetLanguage: settings.targetLanguage,
        model: settings.model,
        promptHash,
      }),
    ]);
    setSegmentsByBlockId(Object.fromEntries(segments.map((segment) => [segment.blockId, segment])));
    setJob(translationJob ? toSnapshot(translationJob) : null);
  }

  if (bootLoading) {
    return <div className="app-card empty-state">Loading reader…</div>;
  }

  if (error && !currentChapter) {
    return (
      <div className="app-card empty-state">
        <p>{error}</p>
        <Link className="button" to="/library">
          Back to Library
        </Link>
      </div>
    );
  }

  return (
    <div className={sidebarOpen ? "reader-page" : "reader-page sidebar-collapsed"}>
      {headerSlot
        ? createPortal(
            <div className="reader-toolbar-inline">
              <div className="reader-toolbar-meta">
                <div className="reader-toolbar-title">
                  <span className="reader-toolbar-book" title={book?.title}>
                    {book?.title ?? "Reader"}
                  </span>
                  <span className="reader-toolbar-chapter muted" title={currentChapter?.title}>
                    {currentChapter?.title}
                    {currentChapter ? ` · ${currentChapter.order + 1}/${chapters.length}` : ""}
                  </span>
                </div>
                <div className="reader-toolbar-group reader-status-group" aria-live="polite">
                  <span className={`reader-status-chip ${job?.status === "running" ? "active" : ""}`}>
                    {compactStatusLabel(job?.status)}
                  </span>
                  <span className="reader-status-chip subtle">
                    {job?.completedBlocks ?? 0}/{job?.totalBlocks ?? totalTranslatableBlocks}
                  </span>
                  {!!failedCount && <span className="reader-status-chip warning">{failedCount}</span>}
                </div>
              </div>

              <div className="reader-toolbar-actions-wrap">
                <div className="reader-toolbar-group reader-toolbar-sidebar-group">
                  <button
                    className="icon-button compact symbol-button sidebar-symbol-button"
                    type="button"
                    onClick={() => setContentsOpen(true)}
                    aria-haspopup="dialog"
                    aria-label="Contents"
                    title="Contents"
                  >
                    <span aria-hidden="true">☰</span>
                  </button>
                  <button
                    className={sidebarOpen ? "terms-chip active" : "terms-chip"}
                    type="button"
                    onClick={() => setSidebarOpen((current) => !current)}
                    aria-expanded={sidebarOpen}
                    aria-controls="reader-sidebar"
                    title={sidebarOpen ? "Hide terms" : "Show terms"}
                  >
                    Terms
                    {/* Visible even with the panel closed, so a conflict still surfaces. */}
                    {glossaryConflicts.length + termContradictions.length ? (
                      <span className="term-badge">{glossaryConflicts.length + termContradictions.length}</span>
                    ) : null}
                  </button>
                </div>

                <div className="reader-toolbar-group reader-toolbar-nav-group">
                  <button
                    className="icon-button compact symbol-button"
                    onClick={() => previousChapter && navigateChapter(previousChapter.chapterId)}
                    disabled={!previousChapter}
                    aria-label="Previous chapter"
                    title="Previous chapter"
                  >
                    <span aria-hidden="true">←</span>
                  </button>
                  <button
                    className="icon-button compact symbol-button"
                    onClick={() => nextChapter && navigateChapter(nextChapter.chapterId)}
                    disabled={!nextChapter}
                    aria-label="Next chapter"
                    title="Next chapter"
                  >
                    <span aria-hidden="true">→</span>
                  </button>
                </div>

                <div className="reader-toolbar-group reader-toolbar-translate-group">
                  <button
                    className="button compact"
                    onClick={() => void runTranslation("resume")}
                    disabled={translationBusy}
                  >
                    {translationStopping ? "Stopping…" : job?.status === "running" ? "Translating…" : "Translate"}
                  </button>
                  {translationBusy ? (
                    <button
                      className="button secondary compact"
                      onClick={() => void stopTranslation()}
                      disabled={!jobId || translationStopping || job?.status === "cancelled"}
                    >
                      Stop
                    </button>
                  ) : null}
                  {canRetranslate ? (
                    <button
                      className="button ghost compact"
                      onClick={() => void runTranslation("retranslate")}
                      title="Translate this chapter again, replacing the current translation"
                    >
                      Retranslate
                    </button>
                  ) : null}
                  {failedCount && !translationBusy ? (
                    <button
                      className="button ghost compact"
                      onClick={() => void runTranslation("retryFailed")}
                    >
                      Retry Failed
                    </button>
                  ) : null}
                </div>
              </div>
            </div>,
            headerSlot,
          )
        : null}

      <aside
        id="reader-sidebar"
        className={sidebarOpen ? "reader-sidebar app-card" : "reader-sidebar app-card hidden"}
      >
        <div className="reader-sidebar-top">
          <input
            className="input term-search"
            type="search"
            value={termFilter}
            placeholder="Search terms"
            aria-label="Search terms"
            onChange={(event) => setTermFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setTermFilter("");
              }
            }}
          />
        </div>

        <TermsPanel
          terms={chapterTerms}
          filter={termFilter}
          conflicts={glossaryConflicts}
          contradictions={termContradictions}
          scan={bookAnalysis}
          scanBusy={analysisBusy}
          fixingTerm={fixingTerm}
          onRetarget={(entry, targetTerm) => void retargetTerm(entry, targetTerm)}
          onSetStatus={(entry, status) => void setTermStatus(entry, status)}
          onFixConflict={(conflict) => void fixConflict(conflict)}
          onUseAlternate={(entry) => void useAlternateTerm(entry)}
          onScan={() => void scanCurrentChapter(true)}
        />

      </aside>

      <section className="reader-main">
        {(job?.lastError || error) && (
          <section className="reader-inline-status">
            {job?.lastError ? <span className="muted">{job.lastError}</span> : null}
            {error ? <span className="muted">{error}</span> : null}
          </section>
        )}

        <div
          className="reader-scroll"
          ref={scrollRef}
          onMouseUp={handleSourceSelection}
          onMouseDown={() => setTermDraft(null)}
        >
          <div className="reader-grid">
            <style>{currentChapter?.styleText ?? ""}</style>
            <style>{currentChapter ? buildReaderTypographyOverrides(currentChapter.chapterId) : ""}</style>
            {currentChapter?.blocks.map((block) => (
                  <ReaderBlock
                    key={block.blockId}
                    block={block}
                chapterScopeId={currentChapter.chapterId}
                bodyClassName={currentChapter.bodyClassName}
                bodyDir={currentChapter.bodyDir}
                bodyLang={currentChapter.bodyLang}
                    translation={segmentsByBlockId[block.blockId]}
                    activeSentenceId={activeSentenceId}
                    onSentenceEnter={setActiveSentenceId}
                    onSentenceLeave={() => setActiveSentenceId(undefined)}
                    onLinkActivate={handleInternalLinkNavigation}
                  />
            ))}
          </div>
        </div>
      </section>

      {termDraft ? (
        <TermPopover
          draft={termDraft}
          onConfirm={(sourceTerm, targetTerm) => void pinTerm(sourceTerm, targetTerm)}
          onDismiss={() => setTermDraft(null)}
        />
      ) : null}

      {contentsOpen ? (
        <ContentsOverlay
          chapters={chapters}
          currentChapterId={currentChapter?.chapterId}
          onSelect={(nextChapterId) => {
            setContentsOpen(false);
            navigateChapter(nextChapterId);
          }}
          onClose={() => setContentsOpen(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * How far a block sits from the top of the scroller.
 *
 * offsetTop is measured from the nearest *positioned* ancestor. Nothing in the
 * reader is positioned, so it answered from the top of the document instead —
 * currently a constant 65px too large, which happened to cancel out because
 * saving and restoring made the same error. This does not rely on that: adding
 * a `position` anywhere above the scroller would have silently broken both.
 */
function offsetWithin(container: HTMLElement, node: HTMLElement): number {
  return node.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
}

async function persistProgress(
  currentChapter: ChapterRecord,
  container: HTMLDivElement,
  progressRepository: ReaderProgressRepository,
): Promise<void> {
  const blockNodes = Array.from(container.querySelectorAll<HTMLElement>("[data-block-id]"));
  const current = blockNodes.reduce<HTMLElement | null>((result, node) => {
    if (offsetWithin(container, node) - 24 <= container.scrollTop) {
      return node;
    }
    return result;
  }, blockNodes[0] ?? null);

  if (!current) {
    return;
  }

  await progressRepository.saveProgress({
    bookId: currentChapter.bookId,
    chapterId: currentChapter.chapterId,
    blockId: current.dataset.blockId ?? currentChapter.blocks[0]?.blockId ?? "",
    intraBlockOffset: container.scrollTop - offsetWithin(container, current),
    updatedAt: new Date().toISOString(),
  });
}

function toSnapshot(job: TranslationJobRecord): TranslationProgressSnapshot {
  return {
    totalBatches: job.totalBatches,
    completedBatches: job.completedBatches,
    totalBlocks: job.totalBlocks,
    completedBlocks: job.completedBlocks,
    failedBlocks: job.failedBlocks,
    activeBatchIndex: job.activeBatchIndex,
    status: job.status,
    lastError: job.lastError,
  };
}

function compactStatusLabel(status: TranslationProgressSnapshot["status"] | undefined): string {
  if (!status) {
    return "Idle";
  }
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tagName = target.tagName;
  return tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT" || target.isContentEditable;
}

function readSidebarPreference(): boolean {
  if (typeof window === "undefined") {
    return true;
  }
  return window.localStorage.getItem(SIDEBAR_PREFERENCE_KEY) !== "false";
}

function writeSidebarPreference(isOpen: boolean): void {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.setItem(SIDEBAR_PREFERENCE_KEY, String(isOpen));
}

function decodeFragment(rawHash: string): string {
  const value = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (!value) {
    return "";
  }

  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripFragment(href: string): string {
  return href.split("#", 1)[0];
}

function scrollToFragment(container: HTMLDivElement | null, fragment: string): void {
  if (!container || !fragment) {
    return;
  }

  const escaped = cssEscape(fragment);
  const target =
    container.querySelector<HTMLElement>(`#${escaped}`) ??
    container.querySelector<HTMLElement>(`a[name="${escaped}"]`);

  if (target) {
    container.scrollTo({
      top: Math.max(0, offsetWithin(container, target) - 20),
    });
  }
}

function buildReaderTypographyOverrides(chapterScopeId: string): string {
  const scope = `.chapter-scope[data-chapter-scope="${chapterScopeId}"] .reader-block-html`;
  return `
${scope} {
  font-size: var(--reader-font-size, 18px) !important;
  line-height: var(--reader-line-height, 1.75) !important;
}
${scope} > p,
${scope} > li,
${scope} > div,
${scope} > section,
${scope} > article,
${scope} > aside,
${scope} > blockquote,
${scope} > pre,
${scope} > table,
${scope} > figure {
  font-size: inherit !important;
  line-height: inherit !important;
}
${scope} > * :not(img):not(svg):not(video):not(audio) {
  font-size: inherit !important;
  line-height: inherit !important;
}
${scope} > h1 { font-size: 1.9em !important; line-height: 1.25 !important; }
${scope} > h2 { font-size: 1.55em !important; line-height: 1.25 !important; }
${scope} > h3 { font-size: 1.35em !important; line-height: 1.25 !important; }
${scope} > h4 { font-size: 1.2em !important; line-height: 1.25 !important; }
${scope} > h5 { font-size: 1.08em !important; line-height: 1.25 !important; }
${scope} > h6 { font-size: 1em !important; line-height: 1.25 !important; }
`.trim();
}

function cssEscape(value: string): string {
  if ("CSS" in window && typeof window.CSS.escape === "function") {
    return window.CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}
