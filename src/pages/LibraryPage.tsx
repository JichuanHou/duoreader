import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAppContext } from "../app/AppContext";
import type { BookRecord, ProgressRecord } from "../app/types";
import { Icon } from "../components/Icon";
import { findOpeningChapter } from "../services/epub";

const FRONTMATTER_LABEL_RE = /^(cover|title\s*page|half\s*title|copyright|colophon|dedication|epigraph|contents|table of contents|toc|front\s*matter|about the (author|book)|also by|praise|acknowledg(e)?ments?|illustrations|list of (figures|tables|illustrations)|foreword|preface)$/i;

export function LibraryPage() {
  const { epubIngestService, libraryRepository, progressRepository, translationRepository, settings } = useAppContext();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [books, setBooks] = useState<BookRecord[]>(() => libraryRepository.getCachedBooks() ?? []);
  const [progressByBook, setProgressByBook] = useState<Record<string, ProgressRecord>>(() => progressRepository.getCachedProgressMap() ?? {});
  const [loading, setLoading] = useState(() => !(libraryRepository.getCachedBooks() && progressRepository.getCachedProgressMap()));
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menuBookId, setMenuBookId] = useState<string | null>(null);

  useEffect(() => { void loadBooks(); }, []);

  useEffect(() => {
    if (!menuBookId) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement | null)?.closest(".book-card-menu-wrap")) setMenuBookId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuBookId(null); };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuBookId]);

  const { continueBooks, libraryBooks } = useMemo(() => {
    const opened = books
      .filter(b => !!progressByBook[b.id])
      .sort((a, b) => progressByBook[b.id].updatedAt.localeCompare(progressByBook[a.id].updatedAt));
    const recent = opened.slice(0, 3);
    const recentIds = new Set(recent.map(b => b.id));
    const rest = books.filter(b => !recentIds.has(b.id));
    return { continueBooks: recent, libraryBooks: rest };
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

  const openBook = async (book: BookRecord, fromBeginning = false) => {
    let chapterId = fromBeginning ? undefined : (progressByBook[book.id] ?? (await progressRepository.getProgress(book.id)))?.chapterId;
    if (!chapterId) {
      chapterId = firstOpeningChapterId(book);
      if (!chapterId) {
        const chapters = await libraryRepository.getChapters(book.id);
        chapterId = findOpeningChapter(chapters)?.chapterId ?? book.toc[0]?.chapterId;
      }
    }
    if (chapterId) navigate(`/reader/${book.id}/${encodeURIComponent(chapterId)}`);
  };

  const warmBook = (book: BookRecord) => {
    void libraryRepository.getChapters(book.id);
    const chId = progressByBook[book.id]?.chapterId ?? firstOpeningChapterId(book) ?? book.toc[0]?.chapterId;
    if (chId) {
      const key = { bookId: book.id, chapterId: chId, targetLanguage: settings.targetLanguage };
      void translationRepository.getSegments(key);
      void translationRepository.getJob(key);
    }
  };

  const deleteBook = async (book: BookRecord) => {
    setMenuBookId(null);
    if (!window.confirm(`Delete "${book.title}" and all cached translations?`)) return;
    await libraryRepository.deleteBook(book.id);
    progressRepository.dropCachedProgress(book.id);
    translationRepository.invalidateBook(book.id);
    await loadBooks();
  };

  const renderCard = (book: BookRecord, featured = false) => {
    const progress = progressByBook[book.id];
    const percent = tocPercent(book, progress?.chapterId);
    const menuOpen = menuBookId === book.id;
    const statusText = percent !== null ? `Book · ${percent}%` : progress ? "Book · Reading" : "Book · New";

    return (
      <article
        key={book.id}
        className={`book-card${featured ? " featured" : ""}${menuOpen ? " menu-open" : ""}`}
        role="button"
        tabIndex={0}
        onMouseEnter={() => warmBook(book)}
        onFocus={() => warmBook(book)}
        onClick={() => void openBook(book)}
        onKeyDown={e => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void openBook(book); }
        }}
      >
        <div className="book-card-cover">
          {book.coverDataUrl ? (
            <img src={book.coverDataUrl} alt="" loading="lazy" />
          ) : (
            <span className="book-card-monogram">{book.title.slice(0, 1).toUpperCase()}</span>
          )}
        </div>
        <div className="book-card-meta">
          <div className="book-card-title" title={book.title}>{book.title}</div>
          <div className="book-card-author" title={book.author}>{book.author || "Unknown author"}</div>
          <div className="book-card-status fig">{statusText}</div>
        </div>
        <div className="book-card-menu-wrap" onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
          <button
            className="book-card-more"
            type="button"
            aria-label={`More actions for ${book.title}`}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            onClick={() => setMenuBookId(cur => (cur === book.id ? null : book.id))}
          >
            <Icon name="more-horizontal" size={16} strokeWidth={2} />
          </button>
          {menuOpen && (
            <div className="book-card-menu" role="menu">
              {progress && (
                <button
                  className="book-card-menu-item"
                  type="button"
                  role="menuitem"
                  onClick={() => { setMenuBookId(null); void openBook(book, true); }}
                >
                  Start from beginning
                </button>
              )}
              <button
                className="book-card-menu-item danger"
                type="button"
                role="menuitem"
                onClick={() => void deleteBook(book)}
              >
                Delete
              </button>
            </div>
          )}
        </div>
      </article>
    );
  };

  return (
    <div
      className="library-page"
      onDragEnter={e => { e.preventDefault(); dragDepthRef.current += 1; setDragging(true); }}
      onDragOver={e => { e.preventDefault(); }}
      onDragLeave={() => { dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (dragDepthRef.current === 0) setDragging(false); }}
      onDrop={e => { e.preventDefault(); dragDepthRef.current = 0; setDragging(false); void importFile(e.dataTransfer.files?.[0]); }}
    >
      {error && (
        <div className="info-banner error-banner"><strong>Import error</strong><p>{error}</p></div>
      )}

      <div className="library-head">
        <h2 className="section-title">Library</h2>
        <button className="button" type="button" onClick={() => fileInputRef.current?.click()} disabled={busy}>
          <Icon name="plus" size={15} strokeWidth={2} />
          {busy ? "Importing…" : "Import EPUB"}
        </button>
      </div>

      {loading && <p className="muted">Loading your library…</p>}

      {!loading && books.length === 0 && (
        <div className="library-empty">
          <p className="muted">No books yet. Drop an <span className="fig">.epub</span> anywhere or import one to start reading.</p>
          <button className="button" type="button" onClick={() => fileInputRef.current?.click()} disabled={busy}>
            <Icon name="plus" size={15} strokeWidth={2} />
            Import EPUB
          </button>
        </div>
      )}

      {continueBooks.length > 0 && (
        <section className="library-section">
          <h3 className="library-section-title">Continue Reading</h3>
          <div className="book-card-grid">
            {continueBooks.map(book => renderCard(book, true))}
          </div>
        </section>
      )}

      {libraryBooks.length > 0 && (
        <section className="library-section">
          <h3 className="library-section-title">{continueBooks.length > 0 ? "All Books" : "Books"}</h3>
          <div className="book-card-grid">
            {libraryBooks.map(book => renderCard(book, false))}
          </div>
        </section>
      )}

      {dragging && (
        <div className="library-drop-overlay" aria-hidden="true">
          <div className="library-drop-card">Drop <span className="fig">.epub</span> to add to Library</div>
        </div>
      )}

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

function firstOpeningChapterId(book: BookRecord): string | undefined {
  const ordered = orderedTocChapters(book);
  return (ordered.find(c => !FRONTMATTER_LABEL_RE.test(c.label.trim())) ?? ordered[0])?.chapterId;
}

function tocPercent(book: BookRecord, chapterId: string | undefined): number | null {
  if (!chapterId || !book.toc.length) return null;
  const ordered = orderedTocChapters(book);
  const index = ordered.findIndex(item => item.chapterId === chapterId);
  return index < 0 ? null : Math.round(((index + 1) / ordered.length) * 100);
}
