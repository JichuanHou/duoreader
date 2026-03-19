import { startTransition, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type {
  BookRecord,
  ChapterRecord,
  GlossaryEntry,
  ProgressRecord,
  TranslationJobRecord,
  TranslationProgressSnapshot,
  TranslationSegmentRecord,
} from "../app/types";
import { useAppContext } from "../app/AppContext";
import { ReaderBlock } from "../components/ReaderBlock";
import {
  createGlossaryEntries,
  detectGlossaryConflicts,
  extractGlossaryCandidates,
  parseGlossaryText,
  serializeGlossaryText,
  type GlossaryCandidate,
  type GlossaryConflict,
} from "../services/glossary";
import { sha256Hex, translationKey } from "../services/utils";
import type { ReaderProgressRepository } from "../storage/repositories";

export function ReaderPage() {
  const { bookId = "", chapterId = "" } = useParams();
  const navigate = useNavigate();
  const {
    settings,
    saveSettings,
    libraryRepository,
    glossaryRepository,
    progressRepository,
    translationRepository,
    translationOrchestrator,
    epubIngestService,
  } = useAppContext();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const restoreProgressRef = useRef<ProgressRecord | null>(null);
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
  const [glossaryConflicts, setGlossaryConflicts] = useState<GlossaryConflict[]>([]);

  const currentIndex = chapters.findIndex((chapter) => chapter.chapterId === currentChapter?.chapterId);
  const previousChapter = currentIndex > 0 ? chapters[currentIndex - 1] : undefined;
  const nextChapter = currentIndex >= 0 ? chapters[currentIndex + 1] : undefined;
  const failedCount = Object.values(segmentsByBlockId).filter((segment) => segment.status === "failed").length;
  const totalTranslatableBlocks = currentChapter?.blocks.filter((block) => block.translatable).length ?? 0;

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
      return;
    }
    void Promise.all([
      glossaryRepository.listBookEntries(bookId),
      glossaryRepository.listResolvedEntries(bookId),
    ]).then(([entries, resolvedEntries]) => {
      if (!cancelled) {
        setBookGlossaryText(serializeGlossaryText(entries));
        setResolvedGlossaryEntries(resolvedEntries);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [bookId, glossaryRepository]);

  useEffect(() => {
    setCandidateTerms(extractGlossaryCandidates(chapters, resolvedGlossaryEntries));
  }, [chapters, resolvedGlossaryEntries]);

  useEffect(() => {
    setGlossaryConflicts(detectGlossaryConflicts(resolvedGlossaryEntries, currentChapter, segmentsByBlockId));
  }, [currentChapter, resolvedGlossaryEntries, segmentsByBlockId]);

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

  useEffect(() => {
    if (!currentChapter || !scrollRef.current) {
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
  }, [currentChapter]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || !currentChapter) {
      return;
    }

    const handleScroll = () => {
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

  async function runTranslation(retryFailedOnly = false): Promise<void> {
    if (!currentChapter) {
      return;
    }
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before translating.");
      return;
    }

    setError(null);
    const glossaryEntries = await glossaryRepository.listResolvedEntries(bookId);
    setResolvedGlossaryEntries(glossaryEntries);
    await translationOrchestrator.translateChapter({
      bookId,
      chapterId: currentChapter.chapterId,
      blocks: currentChapter.blocks,
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      targetLanguage: settings.targetLanguage,
      prompt: settings.prompt,
      glossaryEntries,
      retryFailedOnly,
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

  function addCandidateToGlossary(candidate: GlossaryCandidate): void {
    const line = `${candidate.sourceTerm} = `;
    setBookGlossaryText((current) => {
      const trimmed = current.trimEnd();
      if (trimmed.includes(`${candidate.sourceTerm} =`) || trimmed.includes(`${candidate.sourceTerm} =>`)) {
        return current;
      }
      return trimmed ? `${trimmed}\n${line}` : line;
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

  async function updateTargetLanguage(value: string): Promise<void> {
    const nextSettings = { ...settings, targetLanguage: value, updatedAt: new Date().toISOString() };
    await saveSettings(nextSettings);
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
    <div className="reader-page">
      <aside className="reader-sidebar app-card">
        <div className="stack reader-sidebar-top">
          <Link to="/library" className="reader-back-link">
            Back
          </Link>
          <div className="reader-title-stack">
            <h1 className="section-title reader-book-title">{book?.title ?? "Reader"}</h1>
            <p className="muted reader-chapter-meta">
              {currentChapter?.title}
              {currentChapter ? ` · ${currentChapter.order + 1}/${chapters.length}` : ""}
            </p>
          </div>
        </div>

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
                  <p className="muted glossary-card-sample">{candidate.sample}</p>
                  <button className="button ghost" type="button" onClick={() => addCandidateToGlossary(candidate)}>
                    Add to Book Glossary
                  </button>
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
      </aside>

      <section className="reader-main">
        <header className="reader-toolbar app-card">
          <div className="reader-toolbar-primary">
            <label className="field compact reader-target-field">
              <span>Target</span>
              <input
                className="input"
                value={settings.targetLanguage}
                onChange={(event) => void updateTargetLanguage(event.target.value)}
              />
            </label>
            <span className="reader-status-chip">{job?.status ?? "idle"}</span>
            <span className="reader-status-chip">
              {job?.completedBlocks ?? 0}/{job?.totalBlocks ?? totalTranslatableBlocks} blocks
            </span>
            {!!failedCount && <span className="reader-status-chip warning">{failedCount} failed</span>}
          </div>

          <div className="reader-toolbar-actions">
            <button className="icon-button" onClick={() => previousChapter && navigateChapter(previousChapter.chapterId)} disabled={!previousChapter}>
              Prev
            </button>
            <button className="icon-button" onClick={() => nextChapter && navigateChapter(nextChapter.chapterId)} disabled={!nextChapter}>
              Next
            </button>
            <button className="button" onClick={() => void runTranslation(false)} disabled={job?.status === "running"}>
              {job?.status === "running" ? "Translating…" : "Translate"}
            </button>
            <button
              className="button secondary"
              onClick={() => translationOrchestrator.cancel(jobId)}
              disabled={job?.status !== "running" || !jobId}
            >
              Stop
            </button>
            <button
              className="button ghost"
              onClick={() => void runTranslation(true)}
              disabled={!failedCount || job?.status === "running"}
            >
              Retry Failed
            </button>
          </div>
        </header>

        {(job?.lastError || error || chapterLoading) && (
          <section className="reader-inline-status">
            {chapterLoading ? <span className="muted">Refreshing chapter…</span> : null}
            {job?.lastError ? <span className="muted">{job.lastError}</span> : null}
            {error ? <span className="muted">{error}</span> : null}
          </section>
        )}

        <div className="reader-scroll" ref={scrollRef}>
          <div className="reader-grid">
            <style>{currentChapter?.styleText ?? ""}</style>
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

function cssEscape(value: string): string {
  if ("CSS" in window && typeof window.CSS.escape === "function") {
    return window.CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}
