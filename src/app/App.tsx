import { Navigate, Route, Routes } from "react-router-dom";
import { useEffect, useState } from "react";
import { appContext } from "./AppContext";
import { DEFAULT_SETTINGS, type AppSettings } from "./types";
import { AppShell } from "../components/AppShell";
import { LibraryPage } from "../pages/LibraryPage";
import { ReaderPage } from "../pages/ReaderPage";
import { SettingsPage } from "../pages/SettingsPage";
import { EpubIngestService } from "../services/epub";
import { TranslationOrchestrator } from "../services/translation";
import { applyTheme } from "../services/utils";
import {
  BookEntityAnalysisRepository,
  GlossaryRepository,
  LibraryRepository,
  ReaderProgressRepository,
  SettingsRepository,
  TranslationRepository,
} from "../storage/repositories";
import "../styles/app-shell.css";
import "../styles/pages.css";

const libraryRepository = new LibraryRepository();
const glossaryRepository = new GlossaryRepository();
const bookEntityAnalysisRepository = new BookEntityAnalysisRepository();
const progressRepository = new ReaderProgressRepository();
const settingsRepository = new SettingsRepository();
const translationRepository = new TranslationRepository();
const epubIngestService = new EpubIngestService();
const translationOrchestrator = new TranslationOrchestrator();

export function App() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [ready, setReady] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    settingsRepository
      .getSettings()
      .then((loadedSettings) => {
        if (cancelled) {
          return;
        }
        setSettings(loadedSettings);
        applyTheme(loadedSettings);
        setStartupError(null);
        setReady(true);
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        applyTheme(DEFAULT_SETTINGS);
        setStartupError(
          error instanceof Error
            ? error.message
            : "Failed to initialize local storage.",
        );
        setReady(true);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  async function saveSettings(nextSettings: AppSettings): Promise<void> {
    await settingsRepository.saveSettings(nextSettings);
    setSettings(nextSettings);
    applyTheme(nextSettings);
  }

  if (!ready) {
    return (
      <div className="app-shell">
        <div className="app-shell-main loading-card">
          <h1 className="section-title">DuoReader</h1>
          <p className="muted">Loading your local library and settings…</p>
        </div>
      </div>
    );
  }

  if (startupError) {
    return (
      <div className="app-shell">
        <div className="app-shell-main loading-card">
          <h1 className="section-title">DuoReader</h1>
          <p className="muted">{startupError}</p>
        </div>
      </div>
    );
  }

  return (
    <appContext.Provider
      value={{
        settings,
        saveSettings,
        libraryRepository,
        glossaryRepository,
        bookEntityAnalysisRepository,
        progressRepository,
        settingsRepository,
        translationRepository,
        epubIngestService,
        translationOrchestrator,
      }}
    >
      <AppShell>
        <Routes>
          <Route path="/" element={<Navigate to="/library" replace />} />
          <Route path="/library" element={<LibraryPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/reader/:bookId/:chapterId" element={<ReaderPage />} />
        </Routes>
      </AppShell>
    </appContext.Provider>
  );
}
