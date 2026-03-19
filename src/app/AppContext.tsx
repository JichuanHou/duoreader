import { createContext, useContext } from "react";
import type { AppSettings } from "./types";
import { EpubIngestService } from "../services/epub";
import { TranslationOrchestrator } from "../services/translation";
import {
  BookEntityAnalysisRepository,
  GlossaryRepository,
  LibraryRepository,
  ReaderProgressRepository,
  SettingsRepository,
  TranslationRepository,
} from "../storage/repositories";

export interface AppContextValue {
  settings: AppSettings;
  saveSettings: (settings: AppSettings) => Promise<void>;
  libraryRepository: LibraryRepository;
  glossaryRepository: GlossaryRepository;
  bookEntityAnalysisRepository: BookEntityAnalysisRepository;
  progressRepository: ReaderProgressRepository;
  settingsRepository: SettingsRepository;
  translationRepository: TranslationRepository;
  epubIngestService: EpubIngestService;
  translationOrchestrator: TranslationOrchestrator;
}

export const appContext = createContext<AppContextValue | null>(null);

export function useAppContext(): AppContextValue {
  const value = useContext(appContext);
  if (!value) {
    throw new Error("App context is not available.");
  }
  return value;
}
