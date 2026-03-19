import { Link, NavLink, useLocation } from "react-router-dom";
import type { PropsWithChildren } from "react";

export function AppShell({ children }: PropsWithChildren) {
  const location = useLocation();
  const isReader = location.pathname.startsWith("/reader/");

  return (
    <div className={isReader ? "app-shell reader-shell" : "app-shell"}>
      <div className={isReader ? "app-shell-layout reader-layout" : "app-shell-layout"}>
        <header className={isReader ? "app-shell-header compact reader-header-flat" : "app-shell-header app-card"}>
          <Link to="/library" className="brand-lockup">
            <span className="brand-mark">D</span>
            <div>
              <div className="brand-name">DuoReader</div>
              {!isReader ? <div className="muted">Local-first AI bilingual EPUB reader</div> : null}
            </div>
          </Link>

          {isReader ? <div id="reader-header-slot" className="reader-header-slot" /> : null}

          <nav className={isReader ? "top-nav reader-nav" : "top-nav"}>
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
