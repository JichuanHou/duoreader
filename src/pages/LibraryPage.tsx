import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAppContext } from "../app/AppContext";
import type { BookRecord, ProgressRecord } from "../app/types";
import { Icon } from "../components/Icon";
import { RuleHeading } from "../components/RuleHeading";
import { findOpeningChapter } from "../services/epub";

const FRONTMATTER_LABEL_RE = /^(cover|title\s*page|half\s*title|copyright|colophon|dedication|epigraph|contents|table of contents|toc|front\s*matter|about the (author|book)|also by|praise|acknowledg(e)?ments?|illustrations|list of (figures|tables|illustrations)|foreword|preface)$/i;

interface ResumeState {
  book: BookRecord; chapterId: string; chapterTitle: string; chapterIndex: number; chapterCount: number;
  firstChapterId?: string; lastOpened: string;
}

export function LibraryPage() {
  const { epubIngestService, libraryRepository, progressRepository, translationRepository, settings } = useAppContext();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [books, setBooks] = useState<BookRecord[]>(() => libraryRepository.getCachedBooks() ?? []);
  const [progressByBook, setProgressByBook] = useState<Record<string, ProgressRecord>>(() => progressRepository.getCachedProgressMap() ?? {});
  const [loading, setLoading] = useState(() => !(libraryRepository.getCachedBooks() && progressRepository.getCachedProgressMap()));
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { void loadBooks(); }, []);

  const resume = useMemo<ResumeState | null>(() => {
    const latest = books
      .map(book => ({ book, record: progressByBook[book.id] }))
      .filter((e): e is { book: BookRecord; record: ProgressRecord } => !!e.record)
      .sort((a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt))[0];
    if (!latest) return null;

    const ordered = orderedTocChapters(latest.book);
    const index = ordered.findIndex(c => c.chapterId === latest.record.chapterId);
    const matched = index >= 0 ? ordered[index] : ordered[0];
    const firstNonFrontmatter = ordered.find(c => !FRONTMATTER_LABEL_RE.test(c.label.trim()));
    return {
      book: latest.book,
      chapterId: latest.record.chapterId,
      chapterTitle: matched?.label ?? latest.book.title,
      chapterIndex: Math.max(0, index),
      chapterCount: Math.max(1, ordered.length),
      firstChapterId: firstNonFrontmatter?.chapterId ?? ordered[0]?.chapterId,
      lastOpened: latest.record.updatedAt,
    };
  }, [books, progressByBook]);

  const loadBooks = async () => {
    const hasCache = !!(libraryRepository.getCachedBooks() && progressRepository.getCachedProgressMap());
    if (!hasCache) setLoading(true);
    try {
      const [nextBooks, nextProgress] = await Promise.all([
        libraryRepository.listBooks(),
        progressRepository.listAllProgress(),
      ]);
      setBooks(nextBooks);
      setProgressByBook(nextProgress);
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
      const opening = findOpeningChapter(chapters);
      if (opening?.chapterId) {
        navigate(`/reader/${book.id}/${encodeURIComponent(opening.chapterId)}`);
        return;
      }
      await loadBooks();
    } catch (err) { setError(err instanceof Error ? err.message : "Failed to import EPUB."); }
    finally { setBusy(false); }
  };

  const openBook = async (book: BookRecord) => {
    const progress = progressByBook[book.id] ?? (await progressRepository.getProgress(book.id));
    let chapterId = progress?.chapterId;
    if (!chapterId) {
      const chapters = await libraryRepository.getChapters(book.id);
      chapterId = findOpeningChapter(chapters)?.chapterId ?? book.toc[0]?.chapterId;
    }
    if (chapterId) navigate(`/reader/${book.id}/${encodeURIComponent(chapterId)}`);
  };

  const warmBook = (book: BookRecord, targetChapterId?: string) => {
    void libraryRepository.getChapters(book.id);
    const chId = targetChapterId ?? progressByBook[book.id]?.chapterId ?? book.toc[0]?.chapterId;
    if (chId) {
      const key = { bookId: book.id, chapterId: chId, targetLanguage: settings.targetLanguage };
      void translationRepository.getSegments(key);
      void translationRepository.getJob(key);
    }
  };

  const deleteBook = async (book: BookRecord) => {
    if (!window.confirm(`Delete "${book.title}" and all cached translations?`)) return;
    await libraryRepository.deleteBook(book.id);
    progressRepository.dropCachedProgress(book.id);
    translationRepository.invalidateBook(book.id);
    await loadBooks();
  };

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
          <span className="fig page-stat">{books.length} book{books.length === 1 ? "" : "s"}</span>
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
              <div className="fig continue-note">Last opened {relativeTime(resume.lastOpened)}</div>
            </div>
            <div className="continue-actions">
              <button
                className="button" type="button"
                onMouseEnter={() => warmBook(resume.book, resume.chapterId)}
                onFocus={() => warmBook(resume.book, resume.chapterId)}
                onClick={() => navigate(`/reader/${resume.book.id}/${encodeURIComponent(resume.chapterId)}`)}
              >Continue reading</button>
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
                      <td style={{ textAlign: "right" }}>{new Set(book.toc.map(t => t.chapterId)).size || "—"}</td>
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
                          <button
                            className="button secondary compact" type="button"
                            onMouseEnter={() => warmBook(book)}
                            onFocus={() => warmBook(book)}
                            onClick={() => void openBook(book)}
                          >Open</button>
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

function orderedTocChapters(book: BookRecord) {
  const seen = new Set<string>();
  return [...book.toc].sort((a, b) => a.order - b.order).filter(item => {
    if (seen.has(item.chapterId)) return false;
    seen.add(item.chapterId);
    return true;
  });
}

function tocPosition(book: BookRecord, chapterId: string | undefined) {
  if (!chapterId || !book.toc.length) return null;
  const ordered = orderedTocChapters(book);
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
