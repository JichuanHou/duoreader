import { createContext, useContext } from "react";
import { EpubIngestService, findOpeningChapter } from "../services/epub";
import { TranslationOrchestrator } from "../services/translation";
import {
  GlossaryRepository, LibraryRepository, ReaderProgressRepository,
  SettingsRepository, TranslationRepository,
} from "../storage/repositories";
import type { AppSettings } from "./types";

const translationRepository = new TranslationRepository();

export const services = {
  libraryRepository: new LibraryRepository(),
  glossaryRepository: new GlossaryRepository(),
  progressRepository: new ReaderProgressRepository(),
  settingsRepository: new SettingsRepository(),
  translationRepository,
  epubIngestService: new EpubIngestService(),
  translationOrchestrator: new TranslationOrchestrator(translationRepository),
};

export async function importEpubBook(file: File): Promise<string | undefined> {
  const { book, chapters } = await services.epubIngestService.ingest(file);
  await services.libraryRepository.saveBook(book);
  await services.libraryRepository.replaceChapters(book.id, chapters);
  const opening = findOpeningChapter(chapters);
  return opening?.chapterId ? `/reader/${book.id}/${encodeURIComponent(opening.chapterId)}` : undefined;
}

type AppContextValue = typeof services & { settings: AppSettings; saveSettings: (s: AppSettings) => Promise<void> };
export const appContext = createContext<AppContextValue | null>(null);
export function useAppContext(): AppContextValue {
  const value = useContext(appContext);
  if (!value) throw new Error("App context is not available.");
  return value;
}
