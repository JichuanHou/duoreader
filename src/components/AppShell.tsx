import { Link, NavLink, useLocation } from "react-router-dom";
import type { PropsWithChildren } from "react";

export function AppShell({ children }: PropsWithChildren) {
  const location = useLocation();
  const isReader = location.pathname.startsWith("/reader/");

  // The reader's own bar is drawn by ReaderPage and portalled in: the book, its
  // chapter and the translation all belong to that page, and the shell has
  // nothing of its own to say once you are inside a book.
  if (isReader) {
    return (
      <div className="app-shell reader-shell">
        <header className="reader-header-flat">
          <div id="reader-header-slot" className="reader-header-slot" />
        </header>
        <main>{children}</main>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="app-shell-header">
        <Link to="/library" className="brand-lockup">
          DuoReader
        </Link>
        <nav className="top-nav">
          <NavLink to="/library" className={({ isActive }) => navClassName(isActive)}>
            Library
          </NavLink>
          <NavLink to="/settings" className={({ isActive }) => navClassName(isActive)}>
            Settings
          </NavLink>
        </nav>
      </header>

      <main className="app-shell-main">{children}</main>
    </div>
  );
}

function navClassName(isActive: boolean): string {
  return isActive ? "top-nav-link active" : "top-nav-link";
}
