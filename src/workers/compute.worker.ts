import JSZip from "jszip";
import type { ChapterRecord, GlossaryEntry, TranslationSegmentRecord } from "../app/types";
import {
  detectGlossaryConflicts, detectTermContradictions,
  type GlossaryConflict, type TermContradiction,
} from "../services/glossary";
import { sha256Hex } from "../services/utils";

export interface UnpackedEpub {
  bookId: string;
  textFiles: Record<string, string>;
  base64Files: Record<string, string>;
}

export interface GlossaryAnalysisResult {
  conflicts: GlossaryConflict[];
  contradictions: TermContradiction[];
}

export type WorkerRequest =
  | { id: number; type: "analyzeGlossary"; entries: GlossaryEntry[]; chapter: ChapterRecord | null; segmentsByBlockId: Record<string, TranslationSegmentRecord> }
  | { id: number; type: "unpackEpub"; buffer: ArrayBuffer };

export type WorkerResponse =
  | { id: number; ok: true; result: GlossaryAnalysisResult | UnpackedEpub }
  | { id: number; ok: false; error: string };

const TEXT_EXT = /\.(?:xml|opf|ncx|xhtml|html|htm|css|txt)$/i;

export async function unpackEpubInline(buffer: ArrayBuffer): Promise<UnpackedEpub> {
  const [bookIdHex, zip] = await Promise.all([sha256Hex(buffer), JSZip.loadAsync(buffer)]);
  const textFiles: Record<string, string> = {};
  const base64Files: Record<string, string> = {};
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  await Promise.all(entries.map(async (entry) => {
    if (TEXT_EXT.test(entry.name)) textFiles[entry.name] = await entry.async("text");
    else base64Files[entry.name] = await entry.async("base64");
  }));
  return { bookId: bookIdHex.slice(0, 24), textFiles, base64Files };
}

if (typeof self !== "undefined" && typeof (self as unknown as { document?: unknown }).document === "undefined") {
  const scope = self as unknown as {
    onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
    postMessage: (message: WorkerResponse) => void;
  };
  scope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const req = event.data;
    try {
      if (req.type === "analyzeGlossary") {
        const result: GlossaryAnalysisResult = {
          conflicts: detectGlossaryConflicts(req.entries, req.chapter, req.segmentsByBlockId),
          contradictions: detectTermContradictions(req.entries),
        };
        scope.postMessage({ id: req.id, ok: true, result });
      } else if (req.type === "unpackEpub") {
        const result = await unpackEpubInline(req.buffer);
        scope.postMessage({ id: req.id, ok: true, result });
      }
    } catch (err) {
      scope.postMessage({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}
