import { createContext, useContext } from "react";
import { EpubIngestService } from "../services/epub";
import { TranslationOrchestrator } from "../services/translation";
import {
  BookEntityAnalysisRepository, GlossaryRepository, LibraryRepository,
  ReaderProgressRepository, SettingsRepository, TranslationRepository,
} from "../storage/repositories";
import type { AppSettings } from "./types";

export const services = {
  libraryRepository: new LibraryRepository(),
  glossaryRepository: new GlossaryRepository(),
  bookEntityAnalysisRepository: new BookEntityAnalysisRepository(),
  progressRepository: new ReaderProgressRepository(),
  settingsRepository: new SettingsRepository(),
  translationRepository: new TranslationRepository(),
  epubIngestService: new EpubIngestService(),
  translationOrchestrator: new TranslationOrchestrator(),
};

export type AppContextValue = typeof services & { settings: AppSettings; saveSettings: (s: AppSettings) => Promise<void> };
export const appContext = createContext<AppContextValue | null>(null);
export function useAppContext(): AppContextValue {
  const value = useContext(appContext);
  if (!value) throw new Error("App context is not available.");
  return value;
}
