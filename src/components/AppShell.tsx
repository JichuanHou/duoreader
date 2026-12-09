import { Link, NavLink, useLocation } from "react-router-dom";
import type { PropsWithChildren } from "react";

const navClass = ({ isActive }: { isActive: boolean }) => (isActive ? "top-nav-link active" : "top-nav-link");

export function AppShell({ children }: PropsWithChildren) {
  if (useLocation().pathname.startsWith("/reader/")) {
    return <div className="app-shell reader-shell"><main>{children}</main></div>;
  }
  return (
    <div className="app-shell">
      <header className="app-shell-header">
        <Link to="/library" className="brand-lockup">DuoReader</Link>
        <nav className="top-nav">
          <NavLink to="/library" className={navClass}>Library</NavLink>
          <NavLink to="/settings" className={navClass}>Settings</NavLink>
        </nav>
      </header>
      <main className="app-shell-main">{children}</main>
    </div>
  );
}
