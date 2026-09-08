import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import type {
  BookEntityAnalysisRecord,
  BookRecord,
  ChapterRecord,
  GlossaryEntry,
  ProgressRecord,
  TranslationBatchPhase,
  TranslationJobRecord,
  TranslationProgressSnapshot,
  TranslationRunMode,
  TranslationSegmentRecord,
} from "../app/types";
import { useAppContext } from "../app/AppContext";
import { Icon } from "../components/Icon";
import { ReaderBlock, type ActivatedLink, type ReviewNote } from "../components/ReaderBlock";
import { TermsPanel } from "../components/TermsPanel";
import { TermPopover, type TermDraft } from "../components/TermPopover";
import { NotePopover, type NoteDraft } from "../components/NotePopover";
import { ContentsOverlay, type ChapterTranslationState } from "../components/ContentsOverlay";
import {
  createTermEntry,
  detectGlossaryConflicts,
  detectTermContradictions,
  glossaryEntryId,
  guessTargetTermInContext,
  selectForChapter,
  type GlossaryConflict,
  type TermContradiction,
} from "../services/glossary";
import { BookEntityAnalyzer } from "../services/entityAnalysis";
import {
  collectChapterNotes,
  documentOfBlock,
  findNote,
  noteBodyText,
  type NoteTarget,
} from "../services/notes";
import { PARSER_VERSION } from "../services/epub";
import { TranslationAdapter, type TranslationContextBlock } from "../services/translation";
import { resolvePath, sha256Hex, translationKey } from "../services/utils";
import type { ReaderProgressRepository } from "../storage/repositories";

const bookEntityAnalyzer = new BookEntityAnalyzer();
const translationAdapter = new TranslationAdapter();
/** Preceding lines handed to a single-line review, matching a batch's own context. */
const REVIEW_CONTEXT_BLOCKS = 3;

/**
 * The lines immediately before one block, with their translations.
 *
 * A batch gets its context from what precedes the batch, so only its opening
 * line is ever near it; a line in the middle of a chapter-sized batch is read
 * with nothing around it. Here the reader has named the line, so the context
 * can be gathered around that line instead — which is what lets the reviewer
 * say what is wrong rather than merely that something reads oddly. Given the
 * same line and no context it reported stiff phrasing; given these three it
 * named the actual fault, a kindness rendered as something done against her.
 */
function buildLineContext(
  chapter: ChapterRecord,
  blockId: string,
  segments: Record<string, TranslationSegmentRecord>,
): TranslationContextBlock[] {
  const ordered = chapter.blocks.filter((block) => block.translatable && block.sourceText.trim());
  const index = ordered.findIndex((block) => block.blockId === blockId);
  if (index <= 0) {
    return [];
  }

  return ordered.slice(Math.max(0, index - REVIEW_CONTEXT_BLOCKS), index).map((block) => ({
    sourceText: block.sourceText,
    translatedText: segments[block.blockId]?.translatedText || undefined,
  }));
}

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
  const overflowRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  // Saving is held off until the chapter has been positioned, so the momentary
  // top-of-chapter a fresh render starts at cannot overwrite where you were.
  const restorePendingRef = useRef(true);
  /**
   * The chapter on the page, readable from inside an await. A run outlives
   * the chapter that started it, and what it reloads when it finishes must
   * not land on whatever the reader has turned to since.
   */
  const openChapterIdRef = useRef<string | undefined>(undefined);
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
  /** Which chapters are being mined for terms. Scoped for the same reason
   * runs are: a scan outlives the page that started it. */
  const [scanningChapterIds, setScanningChapterIds] = useState<ReadonlySet<string>>(new Set());
  const [termDraft, setTermDraft] = useState<TermDraft | null>(null);
  const [noteDraft, setNoteDraft] = useState<NoteDraft | null>(null);
  const [noteTranslating, setNoteTranslating] = useState(false);
  /** How many notes each running chapter still has to fetch. Keyed by chapter. */
  const [notesRemainingByChapter, setNotesRemainingByChapter] = useState<Record<string, number>>({});
  const [fixingTerm, setFixingTerm] = useState<{ chapterId: string; sourceTerm: string } | null>(null);
  const [contentsOpen, setContentsOpen] = useState(false);
  const [chapterStates, setChapterStates] = useState<Record<string, ChapterTranslationState>>({});
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(() => readSidebarPreference());
  /**
   * Which chapters have a run in flight, and which are being stopped.
   *
   * Sets rather than a pair of flags, because a run outlives the page that
   * started it: the reader is free to turn to another chapter and start that
   * one too, and one boolean made every chapter wear the state of whichever
   * was translating — the button said Stop on a chapter that was not running,
   * and every untranslated line in it said "Translating this block".
   */
  const [runningChapterIds, setRunningChapterIds] = useState<ReadonlySet<string>>(new Set());
  const [stoppingChapterIds, setStoppingChapterIds] = useState<ReadonlySet<string>>(new Set());
  /** The line currently being looked at again, and what the last look said. */
  const [reviewingBlock, setReviewingBlock] = useState<{ chapterId: string; blockId: string } | null>(
    null,
  );
  const [reviewNotes, setReviewNotes] = useState<Record<string, ReviewNote>>({});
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

  /**
   * Which chapter holds a given document of the book, for resolving the links
   * the book writes between its own files. A chapter is several documents, and
   * a block remembers which one it came from in its id, so the mapping needs
   * nothing stored alongside it.
   */
  const chapterByDocument = useMemo(() => {
    const byDocument = new Map<string, ChapterRecord>();
    for (const chapter of chapters) {
      byDocument.set(stripFragment(chapter.href), chapter);
      for (const block of chapter.blocks) {
        const separator = block.blockId.indexOf("::");
        if (separator > 0) {
          byDocument.set(block.blockId.slice(0, separator), chapter);
        }
      }
    }
    return byDocument;
  }, [chapters]);
  const failedCount = Object.values(segmentsByBlockId).filter((segment) => segment.status === "failed").length;
  const translatedCount = Object.values(segmentsByBlockId).filter(
    (segment) => segment.status === "completed" && !!segment.translatedText,
  ).length;
  // Matches the orchestrator's own filter. A translatable block with no text
  // is never sent, so counting it would put 100% out of reach.
  const totalTranslatableBlocks =
    currentChapter?.blocks.filter((block) => block.translatable && block.sourceText.trim()).length ?? 0;
  const analysisBusy = !!currentChapter && scanningChapterIds.has(currentChapter.chapterId);
  const translationStopping = !!currentChapter && stoppingChapterIds.has(currentChapter.chapterId);
  const translationBusy =
    job?.status === "running" ||
    (!!currentChapter && runningChapterIds.has(currentChapter.chapterId)) ||
    translationStopping;
  const notesRemaining = currentChapter ? (notesRemainingByChapter[currentChapter.chapterId] ?? 0) : 0;
  const canRetranslate = translatedCount > 0 && !translationBusy;
  // Proposals from other chapters are not this chapter's business.
  const chapterTerms = selectForChapter(bookTerms, currentChapter?.chapterId);
  const glossaryConflicts = detectGlossaryConflicts(chapterTerms, currentChapter, segmentsByBlockId);
  const termContradictions = detectTermContradictions(chapterTerms);
  const attentionCount = glossaryConflicts.length + termContradictions.length;

  /*
   * The rule under the header, and the one figure beside the action, both
   * describe the chapter — never the run.
   *
   * A job's totalBlocks is the size of the work list it was given, so a resume
   * over a nearly-finished chapter reports 19 rather than the chapter's 165.
   * Reading completed from storage and total from the job mixed the two scales
   * and produced "165/19". Both now come from the chapter: every block that
   * can be translated, and every one that currently has a translation. Blocks
   * arriving mid-run land in segmentsByBlockId, so this still climbs live.
   */
  const totalBlocks = totalTranslatableBlocks;
  /**
   * Whether the text on screen was made under settings since changed. The
   * prompt and the model no longer decide which translation a chapter has, so
   * this is what is left to say the text came from an older recipe — without
   * it, editing the prompt would silently change nothing visible. Only
   * finished translations are asked: a failure's stamp describes a request
   * that produced no text.
   */
  const staleSettings = describeStaleSettings(
    Object.values(segmentsByBlockId),
    settings.model,
    promptHash,
  );
  const completedBlocks = Math.min(translatedCount, totalBlocks);
  const progressPercent = totalBlocks ? (completedBlocks / totalBlocks) * 100 : 0;

  useEffect(() => {
    setHeaderSlot(document.getElementById("reader-header-slot"));
  }, []);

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

        // Not "has no styleText": that is a fact about the book, not about how
        // it was parsed. 8.5日文 ships a stylesheet.css of zero bytes, so every
        // one of its chapters parsed to an empty style and every open of it
        // re-parsed all 59 documents from the blob — twenty seconds, before a
        // word appeared, for as long as the book was on the shelf. What that
        // condition was for is a record written before the field existed, and
        // the version below already says so.
        const requiresRefresh = nextChapters.some(
          (chapter) =>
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
          // Replace rather than write over: this parser can group the spine
          // into different chapters than the stored ones, and what it no
          // longer produces has to go rather than linger unreachable.
          await libraryRepository.replaceChapters(bookId, reparsed.chapters);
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
    openChapterIdRef.current = desiredChapter.chapterId;
    setCurrentChapter(desiredChapter);
    setActiveSentenceId(undefined);
    // Both are placed against something on the page just left.
    setNoteDraft(null);
    setTermDraft(null);

    if (desiredChapter.chapterId !== chapterId) {
      navigate(`/reader/${bookId}/${encodeURIComponent(desiredChapter.chapterId)}`, { replace: true });
    }
  }, [bookId, chapterId, chapters, navigate]);

  useEffect(() => {
    let cancelled = false;
    if (!bookId) {
      setBookTerms([]);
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
  }, [bookEntityAnalysisRepository, bookId, glossaryRepository, settings.targetLanguage]);

  useEffect(() => {
    if (!currentChapter) {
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
          }),
          translationRepository.getJob({
            bookId,
            chapterId: currentChapter.chapterId,
            targetLanguage: settings.targetLanguage,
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
    settings.targetLanguage,
    translationRepository,
  ]);

  /**
   * How far each chapter has been translated. Read only while the contents
   * panel is open — it is the reason to open it, and asking for every chapter
   * on every chapter change would not earn its keep.
   *
   * Counted from the stored segments rather than the chapter's last job: a job
   * describes the run it was given, so a chapter whose last run was a single
   * retried block would report itself 1/1 and read as fully translated.
   */
  useEffect(() => {
    if (!contentsOpen || !chapters.length) {
      return;
    }

    let cancelled = false;
    void (async () => {
      const entries = await Promise.all(
        chapters.map(async (chapter) => {
          const segments = await translationRepository.getSegments({
            bookId,
            chapterId: chapter.chapterId,
            targetLanguage: settings.targetLanguage,
          });
          const total = chapter.blocks.filter(
            (block) => block.translatable && block.sourceText.trim(),
          ).length;
          const completed = segments.filter(
            (segment) => segment.status === "completed" && !!segment.translatedText,
          ).length;
          return [
            chapter.chapterId,
            {
              completedBlocks: completed,
              totalBlocks: total,
              complete: total > 0 && completed >= total,
            },
          ] as const;
        }),
      );

      if (!cancelled) {
        setChapterStates(Object.fromEntries(entries));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bookId, chapters, contentsOpen, settings.targetLanguage, translationRepository]);

  /** A new chapter starts at the top until we know where it should sit. */
  useLayoutEffect(() => {
    if (!currentChapter || !scrollRef.current) {
      return;
    }

    restorePendingRef.current = true;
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
      // moving the cursor inside a term or filter field jumps chapters. While
      // the contents panel is open they are its cursor, not the book's.
      if (contentsOpen || isTypingTarget(event.target)) {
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
  }, [contentsOpen, nextChapter, previousChapter]);

  useEffect(() => {
    if (!overflowOpen) {
      return;
    }

    const handlePointerDown = (event: MouseEvent): void => {
      if (!overflowRef.current?.contains(event.target as Node)) {
        setOverflowOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOverflowOpen(false);
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
    };
  }, [overflowOpen]);

  const jobId = currentChapter
    ? translationKey({
        bookId,
        chapterId: currentChapter.chapterId,
        targetLanguage: settings.targetLanguage,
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

    return translationOrchestrator.subscribe(jobId, ({ job: nextJob, segments, clearedBlockIds }) => {
      setJob(nextJob);
      if (clearedBlockIds?.length) {
        const discarded = new Set(clearedBlockIds);
        setSegmentsByBlockId((current) =>
          Object.fromEntries(Object.entries(current).filter(([blockId]) => !discarded.has(blockId))),
        );
      }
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
        `Retranslate ${currentChapter.title ? `"${currentChapter.title}"` : "this chapter"}? The current translation is discarded first, then every block is sent to the model again. Stopping partway leaves the chapter part-translated.`,
      )
    ) {
      return;
    }

    // Bound to the chapter it was started on, not to whichever is open when it
    // finishes: the reader is free to turn the page and start another.
    const chapter = currentChapter;
    setError(null);
    markRunning(chapter.chapterId, true);
    markStopping(chapter.chapterId, false);

    // Terms are what keep names stable, so a translation earns them rather
    // than making the reader remember to scan first.
    if (mode !== "retranslate") {
      await scanChapter(chapter);
    }

    const glossaryEntries = selectForChapter(
      await glossaryRepository.listResolvedEntries(bookId, settings.targetLanguage),
      chapter.chapterId,
    );
    try {
      await translationOrchestrator.translateChapter({
        bookId,
        chapterId: chapter.chapterId,
        blocks: chapter.blocks,
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        targetLanguage: settings.targetLanguage,
        prompt: settings.prompt,
        promptHash,
        requestTimeoutMs: 120_000,
        glossaryEntries,
        // Absent in settings saved before the review existed, and read as on.
        refine: settings.refineTranslation !== false,
        mode,
        onlyBlockIds: options.blockIds,
      });
      // The chapter's notes follow it, so a translated chapter is readable
      // including the parts printed at the back of the book.
      if (!options.blockIds?.length) {
        await translateNotesFor(chapter, glossaryEntries);
      }
      await reloadChapterState(chapter.chapterId);
    } catch (runError) {
      // Named, because it may not be the chapter on the page any more.
      const what = chapter.title ? `"${chapter.title}"` : "a chapter";
      setError(
        `Translating ${what} failed: ${runError instanceof Error ? runError.message : String(runError)}`,
      );
    } finally {
      setNotesRemaining(chapter.chapterId, 0);
      markStopping(chapter.chapterId, false);
      markRunning(chapter.chapterId, false);
    }
  }

  /** Adds or removes one chapter from a set held in state. */
  function toggleIn(
    set: (updater: (current: ReadonlySet<string>) => ReadonlySet<string>) => void,
    chapterId: string,
    present: boolean,
  ): void {
    set((current) => {
      if (current.has(chapterId) === present) {
        return current;
      }
      const next = new Set(current);
      if (present) {
        next.add(chapterId);
      } else {
        next.delete(chapterId);
      }
      return next;
    });
  }

  function markRunning(chapterId: string, running: boolean): void {
    toggleIn(setRunningChapterIds, chapterId, running);
  }

  function markStopping(chapterId: string, stopping: boolean): void {
    toggleIn(setStoppingChapterIds, chapterId, stopping);
  }

  function markScanning(chapterId: string, scanning: boolean): void {
    toggleIn(setScanningChapterIds, chapterId, scanning);
  }

  function setNotesRemaining(chapterId: string, remaining: number): void {
    setNotesRemainingByChapter((current) => {
      if ((current[chapterId] ?? 0) === remaining) {
        return current;
      }
      const next = { ...current };
      if (remaining) {
        next[chapterId] = remaining;
      } else {
        delete next[chapterId];
      }
      return next;
    });
  }

  /**
   * Every note the chapter refers to, in one pass, skipping the ones already
   * done. Always a resume even when the chapter is being retranslated: a note
   * is a fixed citation rather than prose being reconsidered, and redoing
   * hundreds of them is not what asking for this chapter again meant.
   *
   * Failures are swallowed. Notes are an extra the chapter did not ask for,
   * and a chapter that translated cleanly must not be reported as failed
   * because a citation at the back of the book could not be fetched.
   */
  async function translateNotesFor(
    chapter: ChapterRecord,
    glossaryEntries: GlossaryEntry[],
  ): Promise<void> {
    const notes = collectChapterNotes({
      chapter,
      chapterOfDocument: (document) => chapterByDocument.get(document),
    });
    if (!notes.length) {
      return;
    }

    const byChapter = new Map<string, NoteTarget[]>();
    for (const note of notes) {
      byChapter.set(note.chapter.chapterId, [...(byChapter.get(note.chapter.chapterId) ?? []), note]);
    }

    setNotesRemaining(chapter.chapterId, notes.length);
    try {
      for (const group of byChapter.values()) {
        const noteChapter = group[0].chapter;
        // Sent as they read, without markers or return links — see translateNote.
        const cleaned = new Map(
          group.map((note) => [
            note.block.blockId,
            noteBodyText(note.block.sourceText, note.marker, note.backLinkTexts),
          ]),
        );
        await translationOrchestrator.translateChapter({
          bookId,
          chapterId: noteChapter.chapterId,
          blocks: noteChapter.blocks.map((block) => {
            const sourceText = cleaned.get(block.blockId);
            return sourceText === undefined ? block : { ...block, sourceText };
          }),
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.model,
          targetLanguage: settings.targetLanguage,
          prompt: settings.prompt,
          promptHash,
          requestTimeoutMs: 120_000,
          glossaryEntries,
          refine: settings.refineTranslation !== false,
          mode: "resume",
          onlyBlockIds: group.map((note) => note.block.blockId),
        });
      }
    } catch (notesError) {
      console.warn("Chapter notes could not be translated", notesError);
    } finally {
      setNotesRemaining(chapter.chapterId, 0);
    }
  }

  /**
   * Reads one line back against its source, on the reader's say-so.
   *
   * A whole-batch review is triage: it reports the few worst lines and passes
   * over the rest, however the batch is sized. Pointing at a line is what puts
   * it in front of the reviewer on its own, which is the only arrangement that
   * reliably gets it looked at — and it costs one or two requests, spent where
   * the reader already suspects something.
   */
  async function reviewBlock(blockId: string): Promise<void> {
    if (!currentChapter || reviewingBlock) {
      return;
    }
    const chapter = currentChapter;
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before reviewing a line.");
      return;
    }

    const block = currentChapter.blocks.find((item) => item.blockId === blockId);
    const existing = segmentsByBlockId[blockId];
    if (!block || !existing?.translatedText.trim()) {
      return;
    }

    setError(null);
    setReviewingBlock({ chapterId: chapter.chapterId, blockId });
    try {
      const glossaryEntries = selectForChapter(
        await glossaryRepository.listResolvedEntries(bookId, settings.targetLanguage),
        currentChapter.chapterId,
      );
      const result = await translationAdapter.reviewBlock({
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        targetLanguage: settings.targetLanguage,
        prompt: settings.prompt,
        glossaryEntries,
        block: { blockId: block.blockId, kind: block.kind, sourceText: block.sourceText },
        currentTranslation: existing.translatedText,
        contextBlocks: buildLineContext(currentChapter, blockId, segmentsByBlockId),
        signal: new AbortController().signal,
        timeoutMs: 120_000,
      });

      if (result.changed) {
        const revised: TranslationSegmentRecord = {
          ...existing,
          translatedText: result.translatedText,
          model: settings.model,
          promptHash,
          status: "completed",
          error: undefined,
          updatedAt: new Date().toISOString(),
        };
        await translationRepository.saveSegments([revised]);
        // Stored either way; shown only if that chapter is still the one open.
        if (openChapterIdRef.current === chapter.chapterId) {
          setSegmentsByBlockId((current) => ({ ...current, [blockId]: revised }));
        }
      }

      setReviewNotes((current) => ({
        ...current,
        [blockId]: {
          suggestions: result.suggestions,
          changed: result.changed,
          // A reading that changed nothing leaves the earlier reading's
          // starting point in place, so Revert still reaches the last edit
          // rather than being emptied by a second look that agreed.
          previousText: result.changed ? existing.translatedText : current[blockId]?.previousText,
        },
      }));
    } catch (reviewError) {
      setError(reviewError instanceof Error ? reviewError.message : "Reviewing this line failed.");
    } finally {
      setReviewingBlock(null);
    }
  }

  /** Puts a reviewed line back the way it was, and retires the note with it. */
  async function revertReview(blockId: string): Promise<void> {
    const note = reviewNotes[blockId];
    const existing = segmentsByBlockId[blockId];
    if (!note?.previousText || !existing || reviewingBlock) {
      return;
    }

    const restored: TranslationSegmentRecord = {
      ...existing,
      translatedText: note.previousText,
      updatedAt: new Date().toISOString(),
    };
    await translationRepository.saveSegments([restored]);
    setSegmentsByBlockId((current) => ({ ...current, [blockId]: restored }));
    setReviewNotes((current) => {
      const { [blockId]: _reverted, ...rest } = current;
      return rest;
    });
  }

  /** Stops the chapter on the page, and only that one. */
  async function stopTranslation(): Promise<void> {
    if (!jobId || !currentChapter) {
      return;
    }

    const chapter = currentChapter;
    markStopping(chapter.chapterId, true);
    markRunning(chapter.chapterId, false);
    const cancelledJobRecord: TranslationJobRecord = {
      id: jobId,
      bookId,
      chapterId: chapter.chapterId,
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
      await reloadChapterState(chapter.chapterId);
    } finally {
      markStopping(chapter.chapterId, false);
    }
  }

  /**
   * A link the book wrote. A note opens where it is referred to; anything else
   * is somewhere to go.
   */
  async function handleInternalLink(link: ActivatedLink): Promise<void> {
    if (!currentChapter) {
      return;
    }

    const note = findNote({
      href: link.href,
      sourceDocument: documentOfBlock(link.block) || currentChapter.href,
      linkText: link.text,
      chapterOfDocument: (document) => chapterByDocument.get(document),
    });

    if (note) {
      setNoteDraft({
        marker: note.marker,
        sourceText: noteBodyText(note.block.sourceText, note.marker, note.backLinkTexts),
        translatedText: await lookUpNoteTranslation(
          note.chapter.chapterId,
          note.block.blockId,
          note.marker,
          note.backLinkTexts,
        ),
        chapterId: note.chapter.chapterId,
        blockId: note.block.blockId,
        backLinkTexts: note.backLinkTexts,
        ...link.at,
      });
      return;
    }

    handleInternalLinkNavigation(link.href);
  }

  /**
   * The note's translation, which is almost never in what the reader has
   * loaded: the note is in another chapter, and only the chapter being read
   * has its segments in hand.
   */
  async function lookUpNoteTranslation(
    noteChapterId: string,
    blockId: string,
    marker: string,
    backLinkTexts: string[],
  ): Promise<string | undefined> {
    const translated =
      noteChapterId === currentChapter?.chapterId
        ? segmentsByBlockId[blockId]?.translatedText
        : (
            await translationRepository.getSegments({
              bookId,
              chapterId: noteChapterId,
              targetLanguage: settings.targetLanguage,
            })
          ).find((segment) => segment.blockId === blockId)?.translatedText;
    return translated ? noteBodyText(translated, marker, backLinkTexts) : undefined;
  }

  /** Translates the one note being looked at, rather than the file it lives in. */
  async function translateNote(draft: NoteDraft): Promise<void> {
    const chapter = chapters.find((candidate) => candidate.chapterId === draft.chapterId);
    if (!chapter || noteTranslating) {
      return;
    }
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before translating.");
      return;
    }

    setNoteTranslating(true);
    try {
      await translationOrchestrator.translateChapter({
        bookId,
        chapterId: chapter.chapterId,
        // The note is sent as it reads, without its marker or its way back:
        // those are the page's furniture, and translating them puts a
        // rendered "back to note reference 1" inside a card with no back.
        blocks: chapter.blocks.map((block) =>
          block.blockId === draft.blockId
            ? {
                ...block,
                sourceText: noteBodyText(block.sourceText, draft.marker, draft.backLinkTexts),
              }
            : block,
        ),
        baseUrl: settings.baseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        targetLanguage: settings.targetLanguage,
        prompt: settings.prompt,
        promptHash,
        requestTimeoutMs: 120_000,
        glossaryEntries: selectForChapter(
          await glossaryRepository.listResolvedEntries(bookId, settings.targetLanguage),
          chapter.chapterId,
        ),
        refine: settings.refineTranslation !== false,
        mode: "resume",
        onlyBlockIds: [draft.blockId],
      });
      const translatedText = await lookUpNoteTranslation(
        draft.chapterId,
        draft.blockId,
        draft.marker,
        draft.backLinkTexts,
      );
      setNoteDraft((current) =>
        current && current.blockId === draft.blockId ? { ...current, translatedText } : current,
      );
      if (draft.chapterId === currentChapter?.chapterId) {
        await reloadChapterState(draft.chapterId);
      }
    } finally {
      setNoteTranslating(false);
    }
  }

  function handleInternalLinkNavigation(rawHref: string): void {
    if (!currentChapter) {
      return;
    }

    const [pathPart, rawFragment = ""] = rawHref.split("#", 2);
    const fragment = decodeURIComponent(rawFragment);
    const resolvedHref = pathPart ? resolvePath(currentChapter.href, pathPart) : currentChapter.href;

    // Matched against every document the chapter is made of, not just the one
    // it starts at. A note, a plate, the second half of a chapter — anything
    // gathered into a chapter keeps its own href in the book's own links, and
    // looking only at chapter.href left those links doing nothing at all.
    const destinationChapter = chapterByDocument.get(stripFragment(resolvedHref));
    if (!destinationChapter) {
      return;
    }

    if (destinationChapter.chapterId === currentChapter.chapterId) {
      if (fragment) {
        scrollToFragment(scrollRef.current, fragment);
      }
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
      }),
    ]);
    return { bookTerms: entries, analysis: analysis ?? null };
  }

  /**
   * Writes one ruling. Entries predating language scoping carry no language and
   * no language in their key; touching one adopts it into the language in
   * effect and moves it to the canonical key, so it stops leaking into other
   * languages. Every path here is the reader ruling on the term, which promotes
   * it out of the chapter that proposed it and into the book.
   */
  async function saveTerm(entry: GlossaryEntry): Promise<void> {
    const targetLanguage = entry.targetLanguage ?? settings.targetLanguage;
    const canonicalId = glossaryEntryId(entry.scope, entry.sourceTerm, entry.bookId, targetLanguage);
    await glossaryRepository.saveEntry({ ...entry, targetLanguage, id: canonicalId, chapterId: undefined });
    if (entry.id !== canonicalId) {
      await glossaryRepository.deleteEntry(entry.id);
    }
  }

  async function persistTerm(entry: GlossaryEntry): Promise<void> {
    await saveTerm(entry);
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

  /** Settles a spelling the terms disagreed on, across every term involved. */
  async function resolveContradiction(
    contradiction: TermContradiction,
    targetTerm: string,
  ): Promise<void> {
    if (!targetTerm) {
      return;
    }
    for (const entry of contradiction.entries) {
      await saveTerm({ ...entry, targetTerm, status: "confirmed" });
    }
    const loaded = await loadTerms();
    setBookTerms(loaded.bookTerms);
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
  /** Named rather than implied, so a scan stays with the chapter it began on. */
  async function scanChapter(chapter: ChapterRecord, force = false): Promise<void> {
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
      setError("Please configure Base URL, API key, and model in Settings before scanning.");
      return;
    }

    markScanning(chapter.chapterId, true);
    try {
      const analysis = await bookEntityAnalyzer.analyzeChapter({
        bookId,
        chapter,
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
      markScanning(chapter.chapterId, false);
    }
  }

  /** Redoes only the blocks that ignored the agreed wording. */
  async function fixConflict(conflict: GlossaryConflict): Promise<void> {
    if (!currentChapter || !conflict.blockIds.length) {
      return;
    }

    const chapterId = currentChapter.chapterId;
    setFixingTerm({ chapterId, sourceTerm: conflict.sourceTerm });
    try {
      await runTranslation("retranslate", { blockIds: conflict.blockIds, skipConfirm: true });
    } finally {
      setFixingTerm((current) =>
        current?.chapterId === chapterId && current.sourceTerm === conflict.sourceTerm ? null : current,
      );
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
    if (openChapterIdRef.current !== targetChapterId) {
      return;
    }
    const [segments, translationJob] = await Promise.all([
      translationRepository.getSegments({
        bookId,
        chapterId: targetChapterId,
        targetLanguage: settings.targetLanguage,
      }),
      translationRepository.getJob({
        bookId,
        chapterId: targetChapterId,
        targetLanguage: settings.targetLanguage,
      }),
    ]);
    // Read again after the await: the reader may have turned the page while
    // this was in flight, and these two set what is on screen.
    if (openChapterIdRef.current !== targetChapterId) {
      return;
    }
    setSegmentsByBlockId(Object.fromEntries(segments.map((segment) => [segment.blockId, segment])));
    setJob(translationJob ? toSnapshot(translationJob) : null);
  }

  if (bootLoading) {
    return <div className="reader-notice">Loading reader…</div>;
  }

  if (error && !currentChapter) {
    return (
      <div className="reader-notice">
        <p>{error}</p>
        <Link className="button" to="/library">
          Back to library
        </Link>
      </div>
    );
  }

  return (
    <div className={sidebarOpen ? "reader-page" : "reader-page sidebar-collapsed"}>
      {headerSlot
        ? createPortal(
            <>
              <div className="reader-bar">
                <div className="reader-bar-left">
                  <Link
                    className="icon-button"
                    to="/library"
                    title="Back to library"
                    aria-label="Back to library"
                  >
                    <Icon name="chevron-left" size={17} />
                  </Link>
                  <span className="reader-bar-book" title={book?.title}>
                    {book?.title ?? "Reader"}
                  </span>
                </div>

                <div className="reader-bar-centre">
                  <button
                    className="icon-button"
                    type="button"
                    onClick={() => previousChapter && navigateChapter(previousChapter.chapterId)}
                    disabled={!previousChapter}
                    aria-label="Previous chapter"
                    title="Previous chapter"
                  >
                    <Icon name="chevron-left" />
                  </button>
                  {/* The chapter is named once, and its name is the way in. */}
                  <button
                    className="button secondary reader-chapter-button"
                    type="button"
                    onClick={() => setContentsOpen(true)}
                    aria-haspopup="dialog"
                    title="Contents"
                  >
                    <Icon name="menu" size={15} />
                    {/* A chapter the book's contents do not name has no name;
                        the button falls back to what it opens. */}
                    <span className="reader-chapter-name">{currentChapter?.title || "Contents"}</span>
                    {currentChapter ? (
                      <span className="fig reader-chapter-count">
                        {String(currentChapter.order + 1).padStart(2, "0")}/{chapters.length}
                      </span>
                    ) : null}
                  </button>
                  <button
                    className="icon-button"
                    type="button"
                    onClick={() => nextChapter && navigateChapter(nextChapter.chapterId)}
                    disabled={!nextChapter}
                    aria-label="Next chapter"
                    title="Next chapter"
                  >
                    <Icon name="chevron-right" />
                  </button>
                </div>

                <div className="reader-bar-right">
                  <span className="fig reader-status-figure" aria-live="polite">
                    {statusReadout({
                      status: job?.status,
                      phase: job?.phase,
                      stopping: translationStopping,
                      scanning: analysisBusy,
                      notesRemaining,
                      completedBlocks,
                      totalBlocks,
                    })}
                  </span>

                  {staleSettings ? (
                    <span
                      className="reader-stale-badge"
                      title={`This chapter was translated with ${staleSettings}. Retranslate it to redo it with the settings in effect now.`}
                    >
                      Older settings
                    </span>
                  ) : null}

                  {translationBusy ? (
                    <button
                      className="button secondary compact"
                      type="button"
                      onClick={() => void stopTranslation()}
                      disabled={!jobId || translationStopping || job?.status === "cancelled"}
                    >
                      Stop
                    </button>
                  ) : (
                    <button
                      className="button compact"
                      type="button"
                      onClick={() => void runTranslation("resume")}
                      disabled={!currentChapter}
                    >
                      Translate
                    </button>
                  )}

                  <div className="reader-overflow" ref={overflowRef}>
                    <button
                      className="icon-button"
                      type="button"
                      onClick={() => setOverflowOpen((current) => !current)}
                      aria-expanded={overflowOpen}
                      aria-haspopup="menu"
                      aria-label="More translation actions"
                      title="More translation actions"
                    >
                      <Icon name="more-horizontal" size={17} strokeWidth={2} />
                    </button>
                    {overflowOpen ? (
                      <div className="reader-overflow-menu" role="menu">
                        <button
                          className="reader-overflow-item"
                          type="button"
                          role="menuitem"
                          disabled={!canRetranslate}
                          onClick={() => {
                            setOverflowOpen(false);
                            void runTranslation("retranslate");
                          }}
                        >
                          Retranslate chapter
                        </button>
                        <button
                          className="reader-overflow-item"
                          type="button"
                          role="menuitem"
                          disabled={!failedCount || translationBusy}
                          onClick={() => {
                            setOverflowOpen(false);
                            void runTranslation("retryFailed");
                          }}
                        >
                          Retry failed
                          {failedCount ? <span className="fig muted">{failedCount}</span> : null}
                        </button>
                        <button
                          className="reader-overflow-item"
                          type="button"
                          role="menuitem"
                          disabled={analysisBusy}
                          onClick={() => {
                            setOverflowOpen(false);
                            if (currentChapter) {
                              void scanChapter(currentChapter, true);
                            }
                          }}
                        >
                          Rescan terms
                        </button>
                      </div>
                    ) : null}
                  </div>

                  <span className="reader-bar-separator" aria-hidden="true" />

                  <button
                    className={sidebarOpen ? "button secondary compact terms-toggle active" : "button secondary compact terms-toggle"}
                    type="button"
                    onClick={() => setSidebarOpen((current) => !current)}
                    aria-expanded={sidebarOpen}
                    aria-controls="reader-sidebar"
                    title={sidebarOpen ? "Hide terms" : "Show terms"}
                  >
                    Terms
                    {/* Visible even with the rail closed, so a conflict still surfaces. */}
                    {attentionCount ? <span className="fig term-badge">{attentionCount}</span> : null}
                  </button>
                </div>
              </div>

              <div
                className="reader-progress-rule"
                role="progressbar"
                aria-label="Chapter translated"
                aria-valuemin={0}
                aria-valuemax={totalBlocks}
                aria-valuenow={completedBlocks}
              >
                <div className="reader-progress-fill" style={{ width: `${progressPercent}%` }} />
              </div>
            </>,
            headerSlot,
          )
        : null}

      <section className="reader-main">
        {job?.lastError || error ? (
          <div className="reader-inline-status">
            {job?.lastError ? <span className="muted">{job.lastError}</span> : null}
            {error ? <span className="muted">{error}</span> : null}
          </div>
        ) : null}

        <div
          className="reader-scroll"
          ref={scrollRef}
          onMouseUp={handleSourceSelection}
          onMouseDown={() => setTermDraft(null)}
        >
          <div className="reader-grid">
            <style>{currentChapter?.styleText ?? ""}</style>
            <style>{currentChapter ? buildReaderTypographyOverrides(currentChapter.chapterId) : ""}</style>

            {/* Names the pairing once, at the head of the two columns. */}
            <div className="reader-column-heads">
              <h6>{languageLabel(book?.language)} · source</h6>
              <h6>{settings.targetLanguage} · translation</h6>
            </div>

            {currentChapter?.blocks.map((block) => (
              <ReaderBlock
                key={block.blockId}
                block={block}
                chapterScopeId={currentChapter.chapterId}
                bodyClassName={currentChapter.bodyClassName}
                bodyDir={currentChapter.bodyDir}
                bodyLang={currentChapter.bodyLang ?? book?.language}
                translation={segmentsByBlockId[block.blockId]}
                translating={translationBusy}
                activeSentenceId={activeSentenceId}
                onSentenceEnter={setActiveSentenceId}
                onSentenceLeave={() => setActiveSentenceId(undefined)}
                onLinkActivate={(link) => void handleInternalLink(link)}
                onRetryBlock={(blockId) =>
                  void runTranslation("retranslate", { blockIds: [blockId], skipConfirm: true })
                }
                reviewing={reviewingBlock?.blockId === block.blockId}
                /* A review running on another chapter is not this one's
                   business — the reader may start one here as well. */
                reviewBusy={reviewingBlock?.chapterId === currentChapter.chapterId}
                reviewNote={reviewNotes[block.blockId]}
                onReviewBlock={(blockId) => void reviewBlock(blockId)}
                onDismissReview={(blockId) =>
                  setReviewNotes((current) => {
                    const { [blockId]: _removed, ...rest } = current;
                    return rest;
                  })
                }
                onRevertReview={(blockId) => void revertReview(blockId)}
              />
            ))}

            {chapterLoading && !currentChapter?.blocks.length ? (
              <p className="muted">Loading chapter…</p>
            ) : null}
          </div>
        </div>
      </section>

      {/* The rail sits beside the translation it governs, so the text can start
          at the page's own left edge. */}
      <aside id="reader-sidebar" className={sidebarOpen ? "terms-rail" : "terms-rail hidden"}>
        <TermsPanel
          terms={chapterTerms}
          conflicts={glossaryConflicts}
          contradictions={termContradictions}
          scan={bookAnalysis}
          scanBusy={analysisBusy}
          fixingTerm={
            fixingTerm && fixingTerm.chapterId === currentChapter?.chapterId
              ? fixingTerm.sourceTerm
              : undefined
          }
          onRetarget={(entry, targetTerm) => void retargetTerm(entry, targetTerm)}
          onSetStatus={(entry, status) => void setTermStatus(entry, status)}
          onFixConflict={(conflict) => void fixConflict(conflict)}
          onUseAlternate={(entry) => void useAlternateTerm(entry)}
          onResolveContradiction={(contradiction, targetTerm) =>
            void resolveContradiction(contradiction, targetTerm)
          }
          onScan={() => currentChapter && void scanChapter(currentChapter, true)}
        />
      </aside>

      {noteDraft ? (
        <NotePopover
          draft={noteDraft}
          translating={noteTranslating}
          onTranslate={(draft) => void translateNote(draft)}
          onDismiss={() => setNoteDraft(null)}
        />
      ) : null}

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
          chapterStates={chapterStates}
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

/**
 * Names the settings a chapter's existing translation disagrees with, or
 * nothing when it was made under the ones in effect. Blank stamps are read as
 * agreement: segments written before either field existed have nothing to say.
 */
function describeStaleSettings(
  segments: TranslationSegmentRecord[],
  model: string,
  promptHash: string,
): string | null {
  const finished = segments.filter(
    (segment) => segment.status === "completed" && !!segment.translatedText,
  );
  if (!finished.length) {
    return null;
  }

  const staleModel = finished.some((segment) => segment.model && segment.model !== model);
  const stalePrompt =
    !!promptHash && finished.some((segment) => segment.promptHash && segment.promptHash !== promptHash);

  if (staleModel && stalePrompt) {
    return "an older prompt and a different model";
  }
  if (staleModel) {
    return "a different model";
  }
  return stalePrompt ? "an older prompt" : null;
}

/** One line where three status chips used to be. */
function statusReadout(input: {
  status: TranslationProgressSnapshot["status"] | undefined;
  phase: TranslationBatchPhase | undefined;
  stopping: boolean;
  scanning: boolean;
  /** Notes run under their own chapter's job, so this counter is the only sign. */
  notesRemaining: number;
  completedBlocks: number;
  totalBlocks: number;
}): string {
  if (input.stopping) {
    return "Stopping…";
  }
  if (input.status === "running") {
    return `${PHASE_VERB[input.phase ?? "translate"]} ${input.completedBlocks}/${input.totalBlocks}`;
  }
  // After the chapter, before the run is over: the chapter's own job has gone
  // quiet and the notes are being fetched under another chapter's, so without
  // this the reader is told "Idle" while requests are still going out.
  if (input.notesRemaining) {
    return `Translating ${input.notesRemaining} note${input.notesRemaining === 1 ? "" : "s"}`;
  }
  if (input.scanning) {
    return "Scanning terms";
  }
  if (!input.totalBlocks || !input.completedBlocks) {
    return "Idle";
  }
  return `${input.completedBlocks}/${input.totalBlocks}`;
}

/**
 * The figure beside the verb counts finished blocks, and the two review passes
 * finish none — they rework the batch the first pass just produced. Naming the
 * pass is what keeps a stationary figure from reading as a hung request.
 */
const PHASE_VERB: Record<TranslationBatchPhase, string> = {
  translate: "Translating",
  reflect: "Reviewing",
  improve: "Refining",
};

/** "en" reads as "English"; anything unrecognised keeps its own spelling. */
function languageLabel(code: string | undefined): string {
  if (!code) {
    return "Source";
  }
  try {
    return new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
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

/**
 * The book's own stylesheet is scoped to the chapter but still outranks the
 * reader's settings, so the settings are restated at the same specificity.
 * Both panes read --pane-font-size, which the translation column narrows: the
 * same measure sets denser in CJK than in Latin script.
 */
function buildReaderTypographyOverrides(chapterScopeId: string): string {
  const scope = `.chapter-scope[data-chapter-scope="${chapterScopeId}"] .reader-block-html`;
  return `
${scope} {
  font-size: var(--pane-font-size, var(--reader-font-size, 18px)) !important;
  line-height: var(--pane-line-height, var(--reader-line-height, 1.72)) !important;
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
${scope} > h1 { font-size: 1.9em !important; line-height: 1.15 !important; }
${scope} > h2 { font-size: 1.55em !important; line-height: 1.15 !important; }
${scope} > h3 { font-size: 1.35em !important; line-height: 1.15 !important; }
${scope} > h4 { font-size: 1.2em !important; line-height: 1.15 !important; }
${scope} > h5 { font-size: 1.08em !important; line-height: 1.15 !important; }
${scope} > h6 { font-size: 1em !important; line-height: 1.15 !important; }
`.trim();
}

function cssEscape(value: string): string {
  if ("CSS" in window && typeof window.CSS.escape === "function") {
    return window.CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}
