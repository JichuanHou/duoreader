import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAppContext } from "../app/AppContext";
import { useAsyncEffect } from "../app/useAsyncEffect";
import type { BookRecord, ProgressRecord } from "../app/types";
import { Icon } from "../components/Icon";
import { RuleHeading } from "../components/RuleHeading";
import { humanBytes } from "../services/utils";

interface ResumeState {
  book: BookRecord; chapterId: string; chapterTitle: string; chapterIndex: number; chapterCount: number;
  firstChapterId?: string; lastOpened: string; translatedBlocks: number; totalBlocks: number;
}

export function LibraryPage() {
  const { epubIngestService, libraryRepository, progressRepository, translationRepository, settings } = useAppContext();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [progressByBook, setProgressByBook] = useState<Record<string, ProgressRecord>>({});
  const [resume, setResume] = useState<ResumeState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { void loadBooks(); }, []);

  useAsyncEffect(async signal => {
    const latest = books
      .map(book => ({ book, record: progressByBook[book.id] }))
      .filter((e): e is { book: BookRecord; record: ProgressRecord } => !!e.record)
      .sort((a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt))[0];
    if (!latest) { if (!signal.aborted) setResume(null); return; }

    const chapters = await libraryRepository.getChapters(latest.book.id);
    const index = chapters.findIndex(c => c.chapterId === latest.record.chapterId);
    const chapter = index >= 0 ? chapters[index] : chapters[0];
    if (!chapter) { if (!signal.aborted) setResume(null); return; }

    const job = await translationRepository.getJob({
      bookId: latest.book.id, chapterId: chapter.chapterId, targetLanguage: settings.targetLanguage,
    });
    if (signal.aborted) return;
    setResume({
      book: latest.book, chapterId: chapter.chapterId, chapterTitle: chapter.title,
      chapterIndex: Math.max(0, index), chapterCount: chapters.length,
      firstChapterId: chapters[0]?.chapterId, lastOpened: latest.record.updatedAt,
      translatedBlocks: job?.completedBlocks ?? 0,
      totalBlocks: job?.totalBlocks || chapter.blocks.filter(b => b.translatable).length,
    });
  }, [books, progressByBook, settings.targetLanguage]);

  const loadBooks = async () => {
    setLoading(true);
    try {
      const nextBooks = await libraryRepository.listBooks();
      const records = await Promise.all(nextBooks.map(async b => [b.id, await progressRepository.getProgress(b.id)] as const));
      setBooks(nextBooks);
      setProgressByBook(Object.fromEntries(records.filter((e): e is [string, ProgressRecord] => !!e[1])));
      setError(null);
    } catch (err) { setError(err instanceof Error ? err.message : "Failed to load books."); }
    finally { setLoading(false); }
  };

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const { book, chapters } = await epubIngestService.ingest(file);
      await libraryRepository.saveBook(book);
      await libraryRepository.replaceChapters(book.id, chapters);
      setError(null);
      if (chapters[0]?.chapterId) {
        navigate(`/reader/${book.id}/${encodeURIComponent(chapters[0].chapterId)}`);
        return;
      }
      await loadBooks();
    } catch (err) { setError(err instanceof Error ? err.message : "Failed to import EPUB."); }
    finally { setBusy(false); }
  };

  const openBook = async (book: BookRecord) => {
    const progress = progressByBook[book.id] ?? (await progressRepository.getProgress(book.id));
    const chapterId = progress?.chapterId ?? (await libraryRepository.getFirstChapter(book.id))?.chapterId ?? book.toc[0]?.chapterId;
    if (chapterId) navigate(`/reader/${book.id}/${encodeURIComponent(chapterId)}`);
  };

  const deleteBook = async (book: BookRecord) => {
    if (!window.confirm(`Delete "${book.title}" and all cached translations?`)) return;
    await libraryRepository.deleteBook(book.id);
    await loadBooks();
  };

  const totalSize = books.reduce((sum, b) => sum + b.fileSize, 0);
  const resumePercent = resume ? ((resume.chapterIndex + 1) / Math.max(1, resume.chapterCount)) * 100 : 0;

  return (
    <div className="page-stack">
      {error && (
        <div className="info-banner error-banner"><strong>Import error</strong><p>{error}</p></div>
      )}

      <div className="page-opening">
        <div>
          <h2 className="section-title">Library</h2>
          <p>Everything — files, progress, translations — stays on this device.</p>
        </div>
        <div className="page-opening-actions">
          <span className="fig page-stat">{books.length} book{books.length === 1 ? "" : "s"} · {humanBytes(totalSize)}</span>
          <button className="button" type="button" onClick={() => fileInputRef.current?.click()} disabled={busy}>
            <Icon name="plus" size={15} strokeWidth={2} />
            {busy ? "Importing…" : "Import EPUB"}
          </button>
        </div>
      </div>

      <div className="rule" />
      {loading && <p className="muted">Loading your library…</p>}

      {resume && (
        <section className="continue-section">
          <div className="cover-plate">
            {resume.book.coverDataUrl ? <img src={resume.book.coverDataUrl} alt={`${resume.book.title} cover`} /> : (
              <div className="cover-typographic">
                <div className="kicker fig muted">{resume.book.createdAt.slice(0, 4)}</div>
                <div className="cover-typographic-foot">
                  <span className="rule" />
                  <div className="cover-title">{resume.book.title}</div>
                  <div className="cover-author">{resume.book.author}</div>
                </div>
              </div>
            )}
          </div>
          <div className="continue-body">
            <div className="kicker continue-kicker">Continue reading</div>
            <div className="continue-title">
              <h3>{resume.book.title}</h3>
              <div className="continue-byline">{resume.book.author}{settings.targetLanguage ? ` · ${settings.targetLanguage}` : ""}</div>
            </div>
            <div className="continue-resume">
              <div className="continue-resume-line">
                <span>{resume.chapterTitle}</span>
                <span className="fig">Chapter {String(resume.chapterIndex + 1).padStart(2, "0")} / {resume.chapterCount}</span>
              </div>
              <div className="progress-rule">
                <div className="progress-rule-fill" style={{ width: `${resumePercent}%` }} />
                <div className="progress-rule-tick" style={{ left: `${resumePercent}%` }} />
              </div>
              <div className="fig continue-note">
                Last opened {relativeTime(resume.lastOpened)}
                {resume.totalBlocks ? ` · ${resume.translatedBlocks} of ${resume.totalBlocks} blocks translated in this chapter` : ""}
              </div>
            </div>
            <div className="continue-actions">
              <button className="button" type="button" onClick={() => navigate(`/reader/${resume.book.id}/${encodeURIComponent(resume.chapterId)}`)}>Continue reading</button>
              {resume.firstChapterId && (
                <button className="button secondary" type="button" onClick={() => navigate(`/reader/${resume.book.id}/${encodeURIComponent(resume.firstChapterId!)}`)}>Start from the beginning</button>
              )}
            </div>
          </div>
        </section>
      )}

      <section className="library-index">
        <RuleHeading>All books</RuleHeading>
        {books.length ? (
          <div className="table-scroll">
            <table className="table">
              <thead><tr>
                <th style={{ width: 56 }} /><th>Title</th><th style={{ width: 150 }}>Author</th>
                <th style={{ width: 110, textAlign: "right" }}>Chapters</th>
                <th style={{ width: 110, textAlign: "right" }}>Size</th>
                <th style={{ width: 210 }}>Last read</th><th style={{ width: 180 }} />
              </tr></thead>
              <tbody>
                {books.map(book => {
                  const pos = tocPosition(book, progressByBook[book.id]?.chapterId);
                  return (
                    <tr key={book.id}>
                      <td style={{ paddingBlock: 12 }}>
                        <div className="book-thumb">
                          {book.coverDataUrl ? <img src={book.coverDataUrl} alt="" /> : book.title.slice(0, 1).toUpperCase()}
                        </div>
                      </td>
                      <td><span className="book-row-title" title={book.title}>{book.title}</span></td>
                      <td className="book-row-author">{book.author}</td>
                      <td style={{ textAlign: "right" }}>{book.toc.length || "—"}</td>
                      <td style={{ textAlign: "right" }}>{humanBytes(book.fileSize)}</td>
                      <td>
                        {pos ? (
                          <div className="book-row-progress">
                            <span className="fig">{pos.label} · {Math.round(pos.percent)}%</span>
                            <div className="progress-rule"><div className="progress-rule-fill" style={{ width: `${pos.percent}%` }} /></div>
                          </div>
                        ) : <span className="muted">Not opened yet</span>}
                      </td>
                      <td>
                        <div className="book-row-actions">
                          <button className="button secondary compact" type="button" onClick={() => void openBook(book)}>Open</button>
                          <button className="button ghost compact" type="button" onClick={() => void deleteBook(book)}>Delete</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : !loading ? (
          <p className="muted">No books yet. Import an <span className="fig">.epub</span> to start a bilingual shelf.</p>
        ) : null}

        <div
          className={dragging ? "drop-target over" : "drop-target"}
          onDragOver={e => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={e => { e.preventDefault(); setDragging(false); void importFile(e.dataTransfer.files?.[0]); }}
        >
          Drop an <span className="fig">.epub</span> here to add it to the shelf
        </div>
      </section>

      <input
        ref={fileInputRef} type="file" accept=".epub,application/epub+zip" hidden
        onChange={async e => { await importFile(e.target.files?.[0]); e.target.value = ""; }}
      />
    </div>
  );
}

function tocPosition(book: BookRecord, chapterId: string | undefined) {
  if (!chapterId || !book.toc.length) return null;
  const ordered = [...book.toc].sort((a, b) => a.order - b.order);
  const index = ordered.findIndex(item => item.chapterId === chapterId);
  return index < 0 ? null : { label: ordered[index].label, percent: ((index + 1) / ordered.length) * 100 };
}

function relativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "recently";
  const mins = Math.round((Date.now() - then) / 60_000);
  if (mins < 1) return "just now";
  const units: [number, string][] = [[60, "minute"], [24, "hour"], [30, "day"], [Infinity, "month"]];
  let n = mins;
  for (const [limit, unit] of units) {
    if (n < limit) return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
    n = Math.round(n / limit);
  }
  return "recently";
}
