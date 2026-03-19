import { Link, NavLink, useLocation } from "react-router-dom";
import type { PropsWithChildren } from "react";

export function AppShell({ children }: PropsWithChildren) {
  const location = useLocation();
  const isReader = location.pathname.startsWith("/reader/");

  return (
    <div className="app-shell">
      <div className="app-shell-layout">
        <header className={isReader ? "app-shell-header app-card compact" : "app-shell-header app-card"}>
          <Link to="/library" className="brand-lockup">
            <span className="brand-mark">D</span>
            <div>
              <div className="brand-name">DuoReader</div>
              {!isReader ? <div className="muted">Local-first AI bilingual EPUB reader</div> : null}
            </div>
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

        <main>{children}</main>
      </div>
    </div>
  );
}

function navClassName(isActive: boolean): string {
  return isActive ? "top-nav-link active" : "top-nav-link";
}
