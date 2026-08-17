import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useNavigate } from "react-router-dom";
import type { BookRecord, ProgressRecord } from "../app/types";
import { useAppContext } from "../app/AppContext";
import { Icon } from "../components/Icon";
import { humanBytes, sha256Hex } from "../services/utils";

/** Everything the opening needs to put you back where you stopped. */
interface ResumeState {
  book: BookRecord;
  chapterId: string;
  chapterTitle: string;
  chapterIndex: number;
  chapterCount: number;
  firstChapterId?: string;
  lastOpened: string;
  translatedBlocks: number;
  totalBlocks: number;
}

export function LibraryPage() {
  const {
    epubIngestService,
    libraryRepository,
    progressRepository,
    translationRepository,
    settings,
  } = useAppContext();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [progressByBook, setProgressByBook] = useState<Record<string, ProgressRecord>>({});
  const [resume, setResume] = useState<ResumeState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadBooks();
  }, []);

  // The opening depends on the prompt in effect, because how much of a chapter
  // is translated is only true for one prompt at a time.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next = await buildResume(books, progressByBook);
      if (!cancelled) {
        setResume(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [books, progressByBook, settings.model, settings.prompt, settings.targetLanguage]);

  async function loadBooks(): Promise<void> {
    setLoading(true);
    try {
      const nextBooks = await libraryRepository.listBooks();
      const records = await Promise.all(
        nextBooks.map(async (book) => [book.id, await progressRepository.getProgress(book.id)] as const),
      );
      setBooks(nextBooks);
      setProgressByBook(
        Object.fromEntries(records.filter((entry): entry is [string, ProgressRecord] => !!entry[1])),
      );
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Failed to load books.");
    } finally {
      setLoading(false);
    }
  }

  async function buildResume(
    candidates: BookRecord[],
    progress: Record<string, ProgressRecord>,
  ): Promise<ResumeState | null> {
    // The book you were last in, not the one most recently imported.
    const latest = candidates
      .map((book) => ({ book, record: progress[book.id] }))
      .filter((entry): entry is { book: BookRecord; record: ProgressRecord } => !!entry.record)
      .sort((left, right) => right.record.updatedAt.localeCompare(left.record.updatedAt))[0];

    if (!latest) {
      return null;
    }

    const chapters = await libraryRepository.getChapters(latest.book.id);
    const index = chapters.findIndex((chapter) => chapter.chapterId === latest.record.chapterId);
    const chapter = index >= 0 ? chapters[index] : chapters[0];
    if (!chapter) {
      return null;
    }

    const promptHash = (await sha256Hex(settings.prompt)).slice(0, 16);
    const job = await translationRepository.getJob({
      bookId: latest.book.id,
      chapterId: chapter.chapterId,
      targetLanguage: settings.targetLanguage,
      model: settings.model,
      promptHash,
    });
    const totalBlocks = job?.totalBlocks || chapter.blocks.filter((block) => block.translatable).length;

    return {
      book: latest.book,
      chapterId: chapter.chapterId,
      chapterTitle: chapter.title,
      chapterIndex: Math.max(0, index),
      chapterCount: chapters.length,
      firstChapterId: chapters[0]?.chapterId,
      lastOpened: latest.record.updatedAt,
      translatedBlocks: job?.completedBlocks ?? 0,
      totalBlocks,
    };
  }

  async function importFile(file: File | undefined): Promise<void> {
    if (!file) {
      return;
    }

    setBusy(true);
    try {
      const { book, chapters } = await epubIngestService.ingest(file);
      await libraryRepository.saveBook(book);
      await libraryRepository.saveChapters(chapters);
      await loadBooks();
      setError(null);
    } catch (uploadError) {
      setError(uploadError instanceof Error ? uploadError.message : "Failed to import EPUB.");
    } finally {
      setBusy(false);
    }
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    await importFile(file);
    event.target.value = "";
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    void importFile(event.dataTransfer.files?.[0]);
  }

  async function openBook(book: BookRecord): Promise<void> {
    const progress = progressByBook[book.id] ?? (await progressRepository.getProgress(book.id));
    const chapters = await libraryRepository.getChapters(book.id);
    const chapterId = progress?.chapterId ?? chapters[0]?.chapterId ?? book.toc[0]?.chapterId;
    if (chapterId) {
      navigate(`/reader/${book.id}/${encodeURIComponent(chapterId)}`);
    }
  }

  function openChapter(bookId: string, chapterId: string): void {
    navigate(`/reader/${bookId}/${encodeURIComponent(chapterId)}`);
  }

  async function deleteBook(book: BookRecord): Promise<void> {
    if (!window.confirm(`Delete "${book.title}" and all cached translations?`)) {
      return;
    }
    await libraryRepository.deleteBook(book.id);
    await loadBooks();
  }

  const totalSize = books.reduce((sum, book) => sum + book.fileSize, 0);
  const resumePercent = resume ? ((resume.chapterIndex + 1) / Math.max(1, resume.chapterCount)) * 100 : 0;

  return (
    <div className="page-stack">
      {error ? (
        <div className="info-banner error-banner">
          <strong>Import error</strong>
          <p>{error}</p>
        </div>
      ) : null}

      <div className="page-opening">
        <div>
          <h2 className="section-title">Library</h2>
          <p>Everything — files, progress, translations — stays on this device.</p>
        </div>
        <div className="page-opening-actions">
          <span className="fig page-stat">
            {books.length} book{books.length === 1 ? "" : "s"} · {humanBytes(totalSize)}
          </span>
          <button className="button" type="button" onClick={() => fileInputRef.current?.click()} disabled={busy}>
            <Icon name="plus" size={15} strokeWidth={2} />
            {busy ? "Importing…" : "Import EPUB"}
          </button>
        </div>
      </div>

      <div className="rule" />

      {loading ? <p className="muted">Loading your library…</p> : null}

      {resume ? (
        <section className="continue-section">
          <div className="cover-plate">
            {resume.book.coverDataUrl ? (
              <img src={resume.book.coverDataUrl} alt={`${resume.book.title} cover`} />
            ) : (
              <TypographicCover book={resume.book} />
            )}
          </div>

          <div className="continue-body">
            <div className="kicker continue-kicker">Continue reading</div>
            <div className="continue-title">
              <h3>{resume.book.title}</h3>
              <div className="continue-byline">
                {resume.book.author}
                {settings.targetLanguage ? ` · ${settings.targetLanguage}` : ""}
              </div>
            </div>

            <div className="continue-resume">
              <div className="continue-resume-line">
                <span>{resume.chapterTitle}</span>
                <span className="fig">
                  Chapter {String(resume.chapterIndex + 1).padStart(2, "0")} / {resume.chapterCount}
                </span>
              </div>
              <div className="progress-rule">
                <div className="progress-rule-fill" style={{ width: `${resumePercent}%` }} />
                <div className="progress-rule-tick" style={{ left: `${resumePercent}%` }} />
              </div>
              <div className="fig continue-note">
                Last opened {relativeTime(resume.lastOpened)}
                {resume.totalBlocks
                  ? ` · ${resume.translatedBlocks} of ${resume.totalBlocks} blocks translated in this chapter`
                  : ""}
              </div>
            </div>

            <div className="continue-actions">
              <button
                className="button"
                type="button"
                onClick={() => openChapter(resume.book.id, resume.chapterId)}
              >
                Continue reading
              </button>
              {resume.firstChapterId ? (
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => openChapter(resume.book.id, resume.firstChapterId!)}
                >
                  Start from the beginning
                </button>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      <section className="library-index">
        <div className="rule-heading">
          <h6>All books</h6>
          <span className="rule" />
        </div>

        {books.length ? (
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 56 }} />
                  <th>Title</th>
                  <th style={{ width: 150 }}>Author</th>
                  <th style={{ width: 110, textAlign: "right" }}>Chapters</th>
                  <th style={{ width: 110, textAlign: "right" }}>Size</th>
                  <th style={{ width: 210 }}>Last read</th>
                  <th style={{ width: 180 }} />
                </tr>
              </thead>
              <tbody>
                {books.map((book) => {
                  const position = tocPosition(book, progressByBook[book.id]?.chapterId);
                  return (
                    <tr key={book.id}>
                      <td style={{ paddingBlock: 12 }}>
                        <div className="book-thumb">
                          {book.coverDataUrl ? (
                            <img src={book.coverDataUrl} alt="" />
                          ) : (
                            book.title.slice(0, 1).toUpperCase()
                          )}
                        </div>
                      </td>
                      <td>
                        <span className="book-row-title" title={book.title}>
                          {book.title}
                        </span>
                      </td>
                      <td className="book-row-author">{book.author}</td>
                      <td style={{ textAlign: "right" }}>{book.toc.length || "—"}</td>
                      <td style={{ textAlign: "right" }}>{humanBytes(book.fileSize)}</td>
                      <td>
                        {position ? (
                          <div className="book-row-progress">
                            <span className="fig">
                              {position.label} · {Math.round(position.percent)}%
                            </span>
                            <div className="progress-rule">
                              <div className="progress-rule-fill" style={{ width: `${position.percent}%` }} />
                            </div>
                          </div>
                        ) : (
                          <span className="muted">Not opened yet</span>
                        )}
                      </td>
                      <td>
                        <div className="book-row-actions">
                          <button
                            className="button secondary compact"
                            type="button"
                            onClick={() => void openBook(book)}
                          >
                            Open
                          </button>
                          <button
                            className="button ghost compact"
                            type="button"
                            onClick={() => void deleteBook(book)}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : !loading ? (
          <p className="muted">
            No books yet. Import an <span className="fig">.epub</span> to start a bilingual shelf.
          </p>
        ) : null}

        <div
          className={dragging ? "drop-target over" : "drop-target"}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          Drop an <span className="fig">.epub</span> here to add it to the shelf
        </div>
      </section>

      <input
        ref={fileInputRef}
        type="file"
        accept=".epub,application/epub+zip"
        hidden
        onChange={(event) => void handleFileChange(event)}
      />
    </div>
  );
}

function TypographicCover({ book }: { book: BookRecord }) {
  const year = book.createdAt.slice(0, 4);
  return (
    <div className="cover-typographic">
      <div className="kicker fig muted">{year}</div>
      <div className="cover-typographic-foot">
        <span className="rule" />
        <div className="cover-title">{book.title}</div>
        <div className="cover-author">{book.author}</div>
      </div>
    </div>
  );
}

/**
 * Where a chapter sits in the book's own table of contents. The table reads
 * from the toc rather than loading every chapter record: the shelf should not
 * pull each book's full text out of storage just to draw a progress line.
 */
function tocPosition(
  book: BookRecord,
  chapterId: string | undefined,
): { label: string; percent: number } | null {
  if (!chapterId || !book.toc.length) {
    return null;
  }
  const ordered = [...book.toc].sort((left, right) => left.order - right.order);
  const index = ordered.findIndex((item) => item.chapterId === chapterId);
  if (index < 0) {
    return null;
  }
  return { label: ordered[index].label, percent: ((index + 1) / ordered.length) * 100 };
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) {
    return "recently";
  }

  const minutes = Math.round((Date.now() - then) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  }

  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  }

  const days = Math.round(hours / 24);
  if (days < 30) {
    return `${days} day${days === 1 ? "" : "s"} ago`;
  }

  const months = Math.round(days / 30);
  return `${months} month${months === 1 ? "" : "s"} ago`;
}
