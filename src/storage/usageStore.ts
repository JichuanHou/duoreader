import { useSyncExternalStore } from "react";

export interface ModelUsage {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  thinkingTokens: number;
  totalTokens: number;
}

export interface RawApiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export type UsageByBook = Record<string, Record<string, ModelUsage>>;

const STORAGE_KEY = "duoreader.usage.v1";
const GLOBAL_BOOK_KEY = "_global";

function loadInitial(): UsageByBook {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as UsageByBook) : {};
  } catch {
    return {};
  }
}

function emptyUsage(): ModelUsage {
  return { requests: 0, promptTokens: 0, completionTokens: 0, thinkingTokens: 0, totalTokens: 0 };
}

function addInto(target: ModelUsage, delta: ModelUsage): ModelUsage {
  return {
    requests: target.requests + delta.requests,
    promptTokens: target.promptTokens + delta.promptTokens,
    completionTokens: target.completionTokens + delta.completionTokens,
    thinkingTokens: target.thinkingTokens + delta.thinkingTokens,
    totalTokens: target.totalTokens + delta.totalTokens,
  };
}

export class ApiUsageStore {
  private data: UsageByBook;
  private listeners = new Set<() => void>();

  constructor(private readonly persist = true) {
    this.data = persist ? loadInitial() : {};
  }

  private emit(): void {
    if (this.persist && typeof window !== "undefined" && typeof localStorage !== "undefined") {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.data)); } catch {}
    }
    for (const cb of Array.from(this.listeners)) cb();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): UsageByBook => this.data;

  record(bookId: string | undefined, model: string, raw?: RawApiUsage | null): void {
    const cleanModel = model.trim() || "unknown";
    const key = bookId?.trim() || GLOBAL_BOOK_KEY;
    const promptTokens = Math.max(0, Number(raw?.prompt_tokens) || 0);
    const completionTokens = Math.max(0, Number(raw?.completion_tokens) || 0);
    const rawTotal = Math.max(0, Number(raw?.total_tokens) || 0);
    const thinkingTokens = Math.max(0, rawTotal - promptTokens - completionTokens);
    const totalTokens = rawTotal || promptTokens + completionTokens;
    const delta: ModelUsage = { requests: 1, promptTokens, completionTokens, thinkingTokens, totalTokens };
    const bookBucket = this.data[key] ?? {};
    const prev = bookBucket[cleanModel] ?? emptyUsage();
    this.data = {
      ...this.data,
      [key]: { ...bookBucket, [cleanModel]: addInto(prev, delta) },
    };
    this.emit();
  }

  reset(): void {
    if (!Object.keys(this.data).length) return;
    this.data = {};
    this.emit();
  }
}

export const usageStore = new ApiUsageStore(true);

export function recordApiUsage(bookId: string | undefined, model: string, raw?: RawApiUsage | null): void {
  usageStore.record(bookId, model, raw);
}

export function aggregateTotalUsage(data: UsageByBook): Record<string, ModelUsage> {
  const totals: Record<string, ModelUsage> = {};
  for (const bookBucket of Object.values(data)) {
    for (const [model, usage] of Object.entries(bookBucket)) {
      totals[model] = addInto(totals[model] ?? emptyUsage(), usage);
    }
  }
  return totals;
}

export function sumModelUsage(byModel: Record<string, ModelUsage>): ModelUsage {
  let out = emptyUsage();
  for (const usage of Object.values(byModel)) out = addInto(out, usage);
  return out;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString("en-US");
}

export function useApiUsage(): UsageByBook {
  return useSyncExternalStore(usageStore.subscribe, usageStore.getSnapshot);
}
