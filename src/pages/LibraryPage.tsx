import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { BookRecord } from "../app/types";
import { useAppContext } from "../app/AppContext";
import { humanBytes } from "../services/utils";

export function LibraryPage() {
  const { epubIngestService, libraryRepository, progressRepository } = useAppContext();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadBooks();
  }, []);

  async function loadBooks(): Promise<void> {
    setLoading(true);
    try {
      setBooks(await libraryRepository.listBooks());
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Failed to load books.");
    } finally {
      setLoading(false);
    }
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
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
      event.target.value = "";
    }
  }

  async function openBook(book: BookRecord): Promise<void> {
    const progress = await progressRepository.getProgress(book.id);
    const chapters = await libraryRepository.getChapters(book.id);
    const chapterId = progress?.chapterId ?? chapters[0]?.chapterId ?? book.toc[0]?.chapterId;
    if (chapterId) {
      navigate(`/reader/${book.id}/${encodeURIComponent(chapterId)}`);
    }
  }

  async function deleteBook(book: BookRecord): Promise<void> {
    if (!window.confirm(`Delete "${book.title}" and all cached translations?`)) {
      return;
    }
    await libraryRepository.deleteBook(book.id);
    await loadBooks();
  }

  return (
    <div className="page-stack">
      <section className="hero-card app-card fade-in">
        <div className="stack">
          <span className="pill">Local-first bilingual reading workspace</span>
          <h1 className="section-title">Read any EPUB in aligned original and translated columns.</h1>
          <p className="muted hero-copy">
            Import books, preserve chapter structure, remember your place, and stream chapter-level
            AI translation with retryable failures.
          </p>
        </div>

        <div className="hero-actions">
          <button className="button" onClick={() => fileInputRef.current?.click()} disabled={busy}>
            {busy ? "Importing EPUB…" : "Import EPUB"}
          </button>
          <Link className="button secondary" to="/settings">
            Configure Translation
          </Link>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".epub,application/epub+zip"
          hidden
          onChange={(event) => void handleFileChange(event)}
        />
      </section>

      {error ? (
        <section className="app-card info-banner error-banner">
          <strong>Import error</strong>
          <p>{error}</p>
        </section>
      ) : null}

      <section className="page-section">
        <div className="section-header">
          <div>
            <h2 className="section-title">Your Library</h2>
            <p className="muted">Books stay on this device, including progress and translation cache.</p>
          </div>
          <span className="pill">{books.length} books</span>
        </div>

        {loading ? (
          <div className="app-card empty-state">Loading your library…</div>
        ) : books.length ? (
          <div className="book-grid">
            {books.map((book) => (
              <article className="book-card app-card fade-in" key={book.id}>
                <div className="book-cover">
                  {book.coverDataUrl ? (
                    <img src={book.coverDataUrl} alt={`${book.title} cover`} />
                  ) : (
                    <div className="book-cover-fallback">{book.title.slice(0, 1).toUpperCase()}</div>
                  )}
                </div>

                <div className="stack">
                  <div>
                    <h3 title={book.title}>{book.title}</h3>
                    <p className="muted">
                      {book.author}
                      {book.language ? ` · ${book.language}` : ""}
                    </p>
                  </div>
                  <div className="book-meta">
                    <span>{humanBytes(book.fileSize)}</span>
                    <span>{book.toc.length || "?"} chapters</span>
                  </div>
                </div>

                <div className="book-actions">
                  <button className="button" onClick={() => void openBook(book)}>
                    Open
                  </button>
                  <button className="button ghost" onClick={() => void deleteBook(book)}>
                    Delete
                  </button>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="app-card empty-state">
            <h3>No books yet</h3>
            <p className="muted">Import your first `.epub` file to start building a bilingual reading shelf.</p>
          </div>
        )}
      </section>
    </div>
  );
}
