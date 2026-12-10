import { useRef, useState, type PropsWithChildren } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { useAppContext } from "../app/AppContext";
import { findOpeningChapter } from "../services/epub";
import { Icon } from "./Icon";

const navClass = ({ isActive }: { isActive: boolean }) => (isActive ? "top-nav-link active" : "top-nav-link");

export function AppShell({ children }: PropsWithChildren) {
  const location = useLocation();
  const navigate = useNavigate();
  const { epubIngestService, libraryRepository } = useAppContext();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  if (location.pathname.startsWith("/reader/")) {
    return <div className="app-shell reader-shell"><main>{children}</main></div>;
  }

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const { book, chapters } = await epubIngestService.ingest(file);
      await libraryRepository.saveBook(book);
      await libraryRepository.replaceChapters(book.id, chapters);
      setImportError(null);
      const opening = findOpeningChapter(chapters);
      if (opening?.chapterId) {
        navigate(`/reader/${book.id}/${encodeURIComponent(opening.chapterId)}`);
      } else {
        navigate("/library");
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "Failed to import EPUB.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app-shell">
      <header className="app-shell-header">
        <Link to="/library" className="brand-lockup">DuoReader</Link>
        <nav className="top-nav">
          <button
            className="button compact"
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
          >
            <Icon name="plus" size={14} strokeWidth={2} />
            {busy ? "Importing…" : "Import EPUB"}
          </button>
          <NavLink to="/settings" className={navClass}>Settings</NavLink>
        </nav>
      </header>
      <input
        ref={fileInputRef} type="file" accept=".epub,application/epub+zip" hidden
        onChange={async e => { await importFile(e.target.files?.[0]); e.target.value = ""; }}
      />
      <main className="app-shell-main">
        {importError && (
          <div className="info-banner error-banner" style={{ marginBottom: 24 }}>
            <strong>Import error</strong>
            <p>{importError}</p>
          </div>
        )}
        {children}
      </main>
    </div>
  );
}
