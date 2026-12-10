import type { ChapterRecord, GlossaryEntry, TranslationSegmentRecord } from "../app/types";
import { detectGlossaryConflicts, detectTermContradictions } from "../services/glossary";
import {
  unpackEpubInline, type GlossaryAnalysisResult, type UnpackedEpub, type WorkerRequest, type WorkerResponse,
} from "./compute.worker";

let workerInstance: Worker | null | undefined;
let nextId = 1;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: unknown) => void }>();

function getWorker(): Worker | null {
  if (workerInstance !== undefined) return workerInstance;
  if (typeof Worker === "undefined") { workerInstance = null; return null; }
  try {
    const worker = new Worker(new URL("./compute.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    };
    worker.onerror = (err) => {
      const error = new Error(err.message || "Compute worker error.");
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
      worker.terminate();
      workerInstance = null;
    };
    workerInstance = worker;
  } catch {
    workerInstance = null;
  }
  return workerInstance;
}

function callWorker<T>(req: WorkerRequest, transfer?: Transferable[]): Promise<T> {
  const worker = getWorker();
  if (!worker) return Promise.reject(new Error("Worker unavailable"));
  return new Promise<T>((resolve, reject) => {
    pending.set(req.id, { resolve: resolve as (value: unknown) => void, reject });
    worker.postMessage(req, transfer ?? []);
  });
}

export async function analyzeGlossaryAsync(
  entries: GlossaryEntry[],
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): Promise<GlossaryAnalysisResult> {
  if (!entries.length) return { conflicts: [], contradictions: [] };
  if (getWorker()) {
    return callWorker<GlossaryAnalysisResult>({
      id: nextId++, type: "analyzeGlossary", entries, chapter, segmentsByBlockId,
    });
  }
  return {
    conflicts: detectGlossaryConflicts(entries, chapter, segmentsByBlockId),
    contradictions: detectTermContradictions(entries),
  };
}

export async function unpackEpubAsync(buffer: ArrayBuffer): Promise<UnpackedEpub> {
  if (getWorker()) {
    return callWorker<UnpackedEpub>({ id: nextId++, type: "unpackEpub", buffer }, [buffer]);
  }
  return unpackEpubInline(buffer);
}

export type { GlossaryAnalysisResult, UnpackedEpub };
