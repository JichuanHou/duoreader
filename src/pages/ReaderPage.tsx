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
import {
  appendAnalysisEntitiesToGlossaryText,
  createGlossaryEntries,
  mergeGlossaryWithAnalysis,
  deriveCandidateSuggestions,
  detectGlossaryConflicts,
  extractGlossaryCandidates,
  parseGlossaryText,
  serializeGlossaryText,
  type GlossaryCandidate,
  type GlossaryConflict,
  type GlossaryCandidateSuggestion,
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
  const restoreProgressRef = useRef<ProgressRecord | null>(null);
  const lastScrollTopRef = useRef(0);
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
  const [bookGlossaryText, setBookGlossaryText] = useState("");
  const [savingGlossary, setSavingGlossary] = useState(false);
  const [resolvedGlossaryEntries, setResolvedGlossaryEntries] = useState<GlossaryEntry[]>([]);
  const [candidateTerms, setCandidateTerms] = useState<GlossaryCandidate[]>([]);
  const [candidateSuggestions, setCandidateSuggestions] = useState<Record<string, GlossaryCandidateSuggestion>>({});
  const [glossaryConflicts, setGlossaryConflicts] = useState<GlossaryConflict[]>([]);
  const [bookSegmentsByBlockId, setBookSegmentsByBlockId] = useState<Record<string, TranslationSegmentRecord>>({});
  const [bookAnalysis, setBookAnalysis] = useState<BookEntityAnalysisRecord | null>(null);
  const [analysisBusy, setAnalysisBusy] = useState(false);
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => readSidebarPreference());
  const [headerHidden, setHeaderHidden] = useState(false);
  const [translationRequested, setTranslationRequested] = useState(false);
  const [translationStopping, setTranslationStopping] = useState(false);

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
      setBookGlossaryText("");
      setResolvedGlossaryEntries([]);
      setBookAnalysis(null);
      return;
    }
    void Promise.all([
      glossaryRepository.listBookEntries(bookId),
      glossaryRepository.listResolvedEntries(bookId),
      bookEntityAnalysisRepository.getAnalysis({
        bookId,
        targetLanguage: settings.targetLanguage,
        model: settings.model,
      }),
    ]).then(([entries, resolvedEntries, analysis]) => {
      if (!cancelled) {
        setBookGlossaryText(serializeGlossaryText(entries));
        setResolvedGlossaryEntries(resolvedEntries);
        setBookAnalysis(analysis ?? null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [bookEntityAnalysisRepository, bookId, glossaryRepository, settings.model, settings.targetLanguage]);

  useEffect(() => {
    setCandidateTerms(extractGlossaryCandidates(chapters, resolvedGlossaryEntries));
  }, [chapters, resolvedGlossaryEntries]);

  useEffect(() => {
    setGlossaryConflicts(detectGlossaryConflicts(resolvedGlossaryEntries, currentChapter, segmentsByBlockId));
  }, [currentChapter, resolvedGlossaryEntries, segmentsByBlockId]);

  useEffect(() => {
    if (!bookId || !promptHash) {
      setBookSegmentsByBlockId({});
      return;
    }

    let cancelled = false;
    void translationRepository
      .listSegmentsForBookContext({
        bookId,
        targetLanguage: settings.targetLanguage,
        model: settings.model,
        promptHash,
      })
      .then((segments) => {
        if (!cancelled) {
          setBookSegmentsByBlockId(Object.fromEntries(segments.map((segment) => [segment.blockId, segment])));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bookId, promptHash, settings.model, settings.targetLanguage, translationRepository]);

  useEffect(() => {
    setCandidateSuggestions(deriveCandidateSuggestions(candidateTerms, chapters, bookSegmentsByBlockId));
  }, [bookSegmentsByBlockId, candidateTerms, chapters]);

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

        restoreProgressRef.current = progress?.chapterId === currentChapter.chapterId ? progress : null;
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

  useLayoutEffect(() => {
    if (!currentChapter || !scrollRef.current) {
      return;
    }

    lastScrollTopRef.current = 0;
    setHeaderHidden(false);

    const fragment = decodeFragment(location.hash);
    if (fragment) {
      requestAnimationFrame(() => {
        scrollToFragment(scrollRef.current, fragment);
      });
      return;
    }

    const progress = restoreProgressRef.current;
    if (!progress || progress.chapterId !== currentChapter.chapterId) {
      scrollRef.current.scrollTo({ top: 0 });
      return;
    }

    const node = scrollRef.current.querySelector<HTMLElement>(`[data-block-id="${cssEscape(progress.blockId)}"]`);
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({
        top: node ? Math.max(0, node.offsetTop + progress.intraBlockOffset - 20) : 0,
      });
    });
  }, [currentChapter, location.hash]);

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

      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }

      saveTimerRef.current = window.setTimeout(() => {
        void persistProgress(currentChapter, container, progressRepository);
      }, 180);
    };

    const handleBeforeUnload = () => {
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

  function navigateChapter(nextChapterId: string): void {
    startTransition(() => {
      navigate(`/reader/${bookId}/${encodeURIComponent(nextChapterId)}`);
    });
  }

  async function runTranslation(mode: TranslationRunMode = "resume"): Promise<void> {
    if (!currentChapter) {
      return;
    }
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before translating.");
      return;
    }
    if (
      mode === "retranslate" &&
      !window.confirm(
        `Retranslate "${currentChapter.title}"? Every block is sent to the model again and the current translation is replaced as results arrive.`,
      )
    ) {
      return;
    }

    setError(null);
    setTranslationRequested(true);
    setTranslationStopping(false);
    const glossaryEntries = mergeGlossaryWithAnalysis(
      await glossaryRepository.listResolvedEntries(bookId),
      bookAnalysis,
      bookId,
    );
    setResolvedGlossaryEntries(glossaryEntries);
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
        onProgress: (snapshot) => setJob(snapshot),
        onBatchComplete: ({ segments, job: batchJob }) => {
          setSegmentsByBlockId((current) => ({
            ...current,
            ...Object.fromEntries(segments.map((segment) => [segment.blockId, segment])),
          }));
          setJob(batchJob);
        },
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

  async function saveBookGlossary(): Promise<void> {
    setSavingGlossary(true);
    try {
      await glossaryRepository.replaceEntries(
        "book",
        createGlossaryEntries({
          lines: parseGlossaryText(bookGlossaryText),
          scope: "book",
          bookId,
          now: new Date().toISOString(),
        }),
        bookId,
      );
      setResolvedGlossaryEntries(await glossaryRepository.listResolvedEntries(bookId));
    } finally {
      setSavingGlossary(false);
    }
  }

  async function analyzeBookEntities(): Promise<void> {
    if (!bookId || !chapters.length) {
      return;
    }
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before running entity analysis.");
      return;
    }

    setAnalysisBusy(true);
    setError(null);
    try {
      const analysis = await bookEntityAnalyzer.analyzeBook({
        bookId,
        chapters,
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        targetLanguage: settings.targetLanguage,
        onProgress: setBookAnalysis,
      });
      setBookAnalysis(analysis);
    } catch (analysisError) {
      setError(analysisError instanceof Error ? analysisError.message : "Book entity analysis failed.");
    } finally {
      setAnalysisBusy(false);
    }
  }

  async function importAnalyzedEntitiesToGlossary(): Promise<void> {
    if (!bookAnalysis?.entities.length) {
      return;
    }

    const nextText = appendAnalysisEntitiesToGlossaryText(bookGlossaryText, bookAnalysis.entities);
    setBookGlossaryText(nextText);
    setSavingGlossary(true);
    try {
      await glossaryRepository.replaceEntries(
        "book",
        createGlossaryEntries({
          lines: parseGlossaryText(nextText),
          scope: "book",
          bookId,
          now: new Date().toISOString(),
        }),
        bookId,
      );
      setResolvedGlossaryEntries(await glossaryRepository.listResolvedEntries(bookId));
    } finally {
      setSavingGlossary(false);
    }
  }

  function addCandidateToGlossary(candidate: GlossaryCandidate): void {
    const suggested = candidateSuggestions[candidate.sourceTerm]?.suggestedTargetTerm;
    const line = `${candidate.sourceTerm} = ${suggested ?? ""}`.trimEnd();
    setBookGlossaryText((current) => {
      const trimmed = current.trimEnd();
      if (trimmed.includes(`${candidate.sourceTerm} =`) || trimmed.includes(`${candidate.sourceTerm} =>`)) {
        return current;
      }
      return trimmed ? `${trimmed}\n${line}` : line;
    });
  }

  async function addCandidateToGlossaryAndSave(candidate: GlossaryCandidate): Promise<void> {
    const suggested = candidateSuggestions[candidate.sourceTerm]?.suggestedTargetTerm;
    if (!suggested) {
      addCandidateToGlossary(candidate);
      return;
    }

    const currentEntries = parseGlossaryText(bookGlossaryText);
    const filtered = currentEntries.filter(
      (entry) => entry.sourceTerm.toLowerCase() !== candidate.sourceTerm.toLowerCase(),
    );
    filtered.push({
      sourceTerm: candidate.sourceTerm,
      targetTerm: suggested,
    });
    const nextText = filtered
      .sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm))
      .map((entry) =>
        entry.note
          ? `${entry.sourceTerm} = ${entry.targetTerm} | ${entry.note}`
          : `${entry.sourceTerm} = ${entry.targetTerm}`,
      )
      .join("\n");
    setBookGlossaryText(nextText);

    setSavingGlossary(true);
    try {
      await glossaryRepository.replaceEntries(
        "book",
        createGlossaryEntries({
          lines: filtered,
          scope: "book",
          bookId,
          now: new Date().toISOString(),
        }),
        bookId,
      );
      setResolvedGlossaryEntries(await glossaryRepository.listResolvedEntries(bookId));
    } finally {
      setSavingGlossary(false);
    }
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
                    onClick={() => setSidebarOpen((current) => !current)}
                    aria-expanded={sidebarOpen}
                    aria-controls="reader-sidebar"
                    aria-label={sidebarOpen ? "Hide contents" : "Show contents"}
                    title={sidebarOpen ? "Hide contents" : "Show contents"}
                  >
                    <span aria-hidden="true">{sidebarOpen ? "≡" : "☰"}</span>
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
        <div className="stack reader-sidebar-top">
          <div className="reader-title-stack">
            <h1 className="section-title reader-book-title">{book?.title ?? "Reader"}</h1>
            <p className="muted reader-chapter-meta">
              {currentChapter?.title}
              {currentChapter ? ` · ${currentChapter.order + 1}/${chapters.length}` : ""}
            </p>
          </div>
        </div>

        <details className="reader-glossary-panel">
          <summary>Book Entity Map</summary>
          <div className="reader-glossary-content">
            <p className="muted">
              Run a one-time whole-book scan before translating to build stable names, places, factions, and world terms.
            </p>
            <div className="glossary-card-actions">
              <button
                className="button secondary"
                type="button"
                onClick={() => void analyzeBookEntities()}
                disabled={analysisBusy}
              >
                {analysisBusy || bookAnalysis?.status === "running" ? "Analyzing…" : bookAnalysis ? "Refresh Analysis" : "Analyze Book"}
              </button>
              {bookAnalysis?.entities.length ? (
                <button
                  className="button ghost"
                  type="button"
                  onClick={() => void importAnalyzedEntitiesToGlossary()}
                  disabled={savingGlossary}
                >
                  Import Suggestions
                </button>
              ) : null}
            </div>
            {bookAnalysis?.summary ? <p className="muted">{bookAnalysis.summary}</p> : null}
            {bookAnalysis?.lastError ? <p className="muted">{bookAnalysis.lastError}</p> : null}
            {bookAnalysis?.processedChunks || bookAnalysis?.totalChunks ? (
              <p className="muted">
                {bookAnalysis.processedChunks}/{bookAnalysis.totalChunks} excerpt chunk(s) processed
              </p>
            ) : null}
            {bookAnalysis?.entities.length ? (
              bookAnalysis.entities.map((entity) => (
                <div className="glossary-card" key={entity.sourceTerm}>
                  <div className="glossary-card-top">
                    <strong>{entity.sourceTerm}</strong>
                    <span className="pill">{entity.category}</span>
                  </div>
                  <p className="muted">
                    Suggested: <strong>{entity.targetTerm}</strong>
                    {entity.confidenceHits > 1 ? ` · seen in ${entity.confidenceHits} chunk(s)` : ""}
                  </p>
                  {entity.summary ? <p className="muted glossary-card-sample">{entity.summary}</p> : null}
                  {entity.aliases?.length ? (
                    <p className="muted">Aliases: {entity.aliases.join(", ")}</p>
                  ) : null}
                </div>
              ))
            ) : (
              <p className="muted">No saved entity analysis for this book and target language yet.</p>
            )}
          </div>
        </details>

        <details className="reader-glossary-panel">
          <summary>Book Glossary</summary>
          <div className="reader-glossary-content">
            <textarea
              className="textarea glossary-textarea compact"
              value={bookGlossaryText}
              onChange={(event) => setBookGlossaryText(event.target.value)}
              placeholder={"Kelsier = 凯西尔\nSkaa = 司卡"}
            />
            <p className="muted">
              One entry per line. Book glossary overrides matching global entries during translation.
            </p>
            <button className="button ghost" type="button" onClick={() => void saveBookGlossary()} disabled={savingGlossary}>
              {savingGlossary ? "Saving…" : "Save Book Glossary"}
            </button>
          </div>
        </details>

        <details className="reader-glossary-panel">
          <summary>Candidate Terms</summary>
          <div className="reader-glossary-content">
            {candidateTerms.length ? (
              candidateTerms.map((candidate) => (
                <div className="glossary-card" key={candidate.sourceTerm}>
                  <div className="glossary-card-top">
                    <strong>{candidate.sourceTerm}</strong>
                    <span className="pill">{candidate.count} hits</span>
                  </div>
                  {candidateSuggestions[candidate.sourceTerm]?.suggestedTargetTerm ? (
                    <p className="muted">
                      Suggested:{" "}
                      <strong>{candidateSuggestions[candidate.sourceTerm].suggestedTargetTerm}</strong>
                      {candidateSuggestions[candidate.sourceTerm].confidenceHits
                        ? ` · ${candidateSuggestions[candidate.sourceTerm].confidenceHits} translated match(es)`
                        : ""}
                    </p>
                  ) : (
                    <p className="muted">No translation suggestion yet. Insert it into the glossary and fill it manually.</p>
                  )}
                  {candidateSuggestions[candidate.sourceTerm]?.alternatives?.length ? (
                    <p className="muted">
                      Alternatives: {candidateSuggestions[candidate.sourceTerm].alternatives.join(", ")}
                    </p>
                  ) : null}
                  <p className="muted glossary-card-sample">{candidate.sample}</p>
                  <div className="glossary-card-actions">
                    <button className="button ghost" type="button" onClick={() => addCandidateToGlossary(candidate)}>
                      {candidateSuggestions[candidate.sourceTerm]?.suggestedTargetTerm
                        ? "Insert Suggested"
                        : "Insert Blank Entry"}
                    </button>
                    <button
                      className="button secondary"
                      type="button"
                      onClick={() => void addCandidateToGlossaryAndSave(candidate)}
                      disabled={savingGlossary || !candidateSuggestions[candidate.sourceTerm]?.suggestedTargetTerm}
                    >
                      Add & Save
                    </button>
                  </div>
                </div>
              ))
            ) : (
              <p className="muted">No repeated proper-noun candidates detected yet.</p>
            )}
          </div>
        </details>

        <details className="reader-glossary-panel">
          <summary>Consistency Check</summary>
          <div className="reader-glossary-content">
            {glossaryConflicts.length ? (
              glossaryConflicts.map((conflict) => (
                <div className="glossary-card warning" key={conflict.sourceTerm}>
                  <div className="glossary-card-top">
                    <strong>{conflict.sourceTerm}</strong>
                    <span className="pill">Expected {conflict.expectedTargetTerm}</span>
                  </div>
                  <p className="muted">
                    {conflict.mismatchedCount} translated block(s) in this chapter do not contain the expected glossary term.
                  </p>
                  {conflict.alternativeTerms.length ? (
                    <p className="muted">Possible alternatives seen: {conflict.alternativeTerms.join(", ")}</p>
                  ) : null}
                  {conflict.examples.map((example, index) => (
                    <p className="muted glossary-card-sample" key={`${conflict.sourceTerm}-${index}`}>
                      {example}
                    </p>
                  ))}
                </div>
              ))
            ) : (
              <p className="muted">No glossary consistency issues detected in the current translated chapter.</p>
            )}
          </div>
        </details>

        <nav className="toc-list">
          {chapters.map((chapter) => (
            <button
              className={chapter.chapterId === currentChapter?.chapterId ? "toc-item active" : "toc-item"}
              key={chapter.id}
              onClick={() => navigateChapter(chapter.chapterId)}
            >
              <span>{chapter.order + 1}</span>
              <span>{chapter.title}</span>
            </button>
          ))}
        </nav>
      </aside>

      <section className="reader-main">
        {(job?.lastError || error) && (
          <section className="reader-inline-status">
            {job?.lastError ? <span className="muted">{job.lastError}</span> : null}
            {error ? <span className="muted">{error}</span> : null}
          </section>
        )}

        <div className="reader-scroll" ref={scrollRef}>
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
    </div>
  );
}

async function persistProgress(
  currentChapter: ChapterRecord,
  container: HTMLDivElement,
  progressRepository: ReaderProgressRepository,
): Promise<void> {
  const blockNodes = Array.from(container.querySelectorAll<HTMLElement>("[data-block-id]"));
  const current = blockNodes.reduce<HTMLElement | null>((result, node) => {
    if (node.offsetTop - 24 <= container.scrollTop) {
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
    intraBlockOffset: container.scrollTop - current.offsetTop,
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
      top: Math.max(0, target.offsetTop - 20),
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
