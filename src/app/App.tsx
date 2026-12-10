import { useState } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { AppShell } from "../components/AppShell";
import { LibraryPage } from "../pages/LibraryPage";
import { ReaderPage } from "../pages/ReaderPage";
import { SettingsPage } from "../pages/SettingsPage";
import { applyTheme } from "../services/utils";
import "../styles/app-shell.css";
import "../styles/pages.css";
import { appContext, services } from "./AppContext";
import { DEFAULT_SETTINGS, type AppSettings } from "./types";
import { useAsyncEffect } from "./useAsyncEffect";

export function App() {
  const [initialCached] = useState<AppSettings | null>(() => {
    const cached = services.settingsRepository.getCachedSettings();
    if (cached) applyTheme(cached);
    return cached;
  });
  const [settings, setSettings] = useState<AppSettings>(initialCached ?? DEFAULT_SETTINGS);
  const [ready, setReady] = useState(!!initialCached);
  const [startupError, setStartupError] = useState<string | null>(null);

  useAsyncEffect(async (signal) => {
    try {
      const loaded = await services.settingsRepository.getSettings();
      if (signal.aborted) return;
      setSettings(loaded); applyTheme(loaded); setStartupError(null);
    } catch (error) {
      if (signal.aborted) return;
      applyTheme(DEFAULT_SETTINGS);
      setStartupError(error instanceof Error ? error.message : "Failed to initialize local storage.");
    }
    setReady(true);
  }, []);

  async function saveSettings(next: AppSettings): Promise<void> {
    await services.settingsRepository.saveSettings(next);
    setSettings(next); applyTheme(next);
  }

  if (!ready || startupError) {
    return (
      <div className="app-shell"><div className="app-shell-main loading-card">
        <h1 className="section-title">DuoReader</h1>
        <p className="muted">{startupError || "Loading your local library and settings…"}</p>
      </div></div>
    );
  }

  return (
    <appContext.Provider value={{ ...services, settings, saveSettings }}>
      <AppShell><Routes>
        <Route path="/" element={<Navigate to="/library" replace />} />
        <Route path="/library" element={<LibraryPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/reader/:bookId/:chapterId" element={<ReaderPage />} />
      </Routes></AppShell>
    </appContext.Provider>
  );
}
