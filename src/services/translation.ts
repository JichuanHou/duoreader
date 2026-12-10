import { responseText, extractStructuredPayload, postChat, supportsCustomTemperature, type ModelConnection } from "./modelApi";
import {
  DEFAULT_PROMPT, type BookDossier, type ChapterRecord, type GlossaryEntry, type NormalizedBlock, type TocItem,
  type TranslationBatchPhase, type TranslationBatchResult, type TranslationBatchUpdate, type TranslationBlockInput,
  type TranslationKey, type TranslationJobRecord, type TranslationProgressSnapshot, type TranslationRunMode,
  type TranslationSegmentRecord,
} from "../app/types";
import { TranslationRepository } from "../storage/repositories";
import { recordApiUsage, type RawApiUsage } from "../storage/usageStore";
import { findOpeningChapter } from "./epub";
import { buildGlossaryPrompt, filterRelevantGlossary } from "./glossary";
import { nowIso, sha256Hex, translationKey } from "./utils";

interface TranslateBatchArgs extends ModelConnection {
  bookId?: string;
  targetLanguage: string; prompt: string; glossaryEntries: GlossaryEntry[]; dossier?: BookDossier;
  blocks: TranslationBlockInput[]; contextBlocks?: TranslationContextBlock[];
  signal: AbortSignal; timeoutMs?: number; refine?: boolean;
  onPhase?: (phase: TranslationBatchPhase) => void;
}

interface TranslateChapterArgs extends TranslationKey, ModelConnection {
  blocks: NormalizedBlock[]; prompt: string; promptHash?: string; requestTimeoutMs?: number;
  glossaryEntries?: GlossaryEntry[]; dossier?: BookDossier; refine?: boolean;
  mode?: TranslationRunMode; onlyBlockIds?: string[]; priorityBlockId?: string; maxBatches?: number;
}

export interface TranslationContextBlock { sourceText: string; translatedText?: string }
interface ChatRequest { system: string; user: string; json?: boolean; temperature?: number }
type TranslationListener = (update: TranslationBatchUpdate) => void;

const MAX_BATCH_CHARS = 2400;
const MAX_BATCH_BLOCKS = 24;
const CONTEXT_BLOCK_COUNT = 3;
const MAX_CONTEXT_CHARS = 800;
const TRANSLATION_REQUEST_TIMEOUT_MS = 180_000;
const MAX_REQUEST_ATTEMPTS = 4;
const MAX_UNREADABLE_REPLY_ATTEMPTS = 3;
const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export class TranslationAdapter {
  async testConnection(args: ModelConnection & { signal?: AbortSignal }): Promise<{ ok: true; message: string }> {
    const baseUrl = args.baseUrl.trim().replace(/\/$/, "");
    const apiKey = args.apiKey.trim();
    const model = args.model.trim();
    if (!baseUrl || !apiKey || !model) {
      throw new Error("Base URL, API key, and model are all required.");
    }
    const response = await postChat(
      baseUrl,
      apiKey,
      { model, stream: false, max_tokens: 16, messages: [{ role: "user", content: "Reply with OK." }] },
      args.signal,
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Connection test failed (${response.status}): ${body || response.statusText}`);
    }
    return { ok: true, message: "Connection succeeded." };
  }

  async buildBookDossier(args: ModelConnection & {
    bookId?: string;
    title: string; author: string; sourceLanguage?: string; targetLanguage: string;
    excerpt: string; toc?: string[]; signal: AbortSignal; timeoutMs?: number;
  }): Promise<BookDossier | null> {
    const trimmed = args.excerpt.trim().slice(0, 12_000);
    if (!trimmed) return null;
    const payload: Record<string, unknown> = {
      title: args.title, author: args.author, sourceLanguage: args.sourceLanguage ?? "unknown", excerpt: trimmed,
    };
    if (args.toc?.length) payload.toc = args.toc.slice(0, 60);
    const request: ChatRequest = {
      system: buildDossierSystemPrompt(args.targetLanguage),
      user: JSON.stringify(payload),
      json: true,
      temperature: 0,
    };
    const response = await this.sendChatCompletionRequest(request, args, false);
    const json = await response.json() as { usage?: RawApiUsage; choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }> };
    recordApiUsage(args.bookId, args.model, json.usage);
    const raw = responseText(json);
    const parsed = extractStructuredPayload(raw) as { voice?: string; terms?: { source?: string; target?: string }[]; rules?: string[] };
    const voice = typeof parsed.voice === "string" ? parsed.voice.trim() : "";
    const terms = Array.isArray(parsed.terms)
      ? parsed.terms
          .filter((t) => typeof t?.source === "string" && typeof t?.target === "string" && t.source.trim() && t.target.trim())
          .slice(0, 24)
          .map((t) => ({ source: t.source!.trim(), target: t.target!.trim() }))
      : [];
    const rules = Array.isArray(parsed.rules)
      ? parsed.rules.filter((r): r is string => typeof r === "string" && !!r.trim()).slice(0, 5).map((r) => r.trim())
      : [];
    if (!voice && !terms.length) return null;
    return { voice, terms, rules, targetLanguage: args.targetLanguage, updatedAt: nowIso() };
  }

  async translateBatch(args: TranslateBatchArgs): Promise<TranslationBatchResult[]> {
    args.onPhase?.("translate");
    const zh = isSimplifiedChinese(args.targetLanguage);
    let draft: TranslationBatchResult[] = [];
    for (let attempt = 1; ; attempt += 1) {
      const text = await this.complete(buildPass1Request(args), args);
      const parsed = parseAnchored(text, args.blocks);
      const filled = parsed.filter((r) => r.translatedText.trim()).length;
      if (filled >= Math.ceil(args.blocks.length * 0.85)) {
        draft = parsed.map((r) => ({ ...r, translatedText: zh ? deterministicGuard(r.translatedText) : r.translatedText }));
        break;
      }
      if (args.signal.aborted || attempt >= MAX_UNREADABLE_REPLY_ATTEMPTS) {
        if (filled > 0) {
          draft = parsed.map((r) => ({ ...r, translatedText: zh ? deterministicGuard(r.translatedText) : r.translatedText }));
          break;
        }
        throw new Error(`Model reply could not be aligned to numbered paragraphs. Asked ${attempt} time${attempt === 1 ? "" : "s"}.`);
      }
    }

    if (!args.refine || !draft.some((d) => d.translatedText.trim())) return draft;

    try {
      args.onPhase?.("improve");
      const polishedRaw = await this.complete(buildPass2Request(args, draft), args);
      const polished = parseAnchored(polishedRaw, args.blocks);
      const draftMap = new Map(draft.map((d) => [d.blockId, d.translatedText]));
      return args.blocks.map((b, i) => {
        const candidate = polished[i]?.translatedText.trim() || draftMap.get(b.blockId) || "";
        return { blockId: b.blockId, translatedText: zh ? deterministicGuard(candidate) : candidate };
      });
    } catch (error) {
      if (args.signal.aborted) throw error;
      console.warn("Literary rewrite skipped; keeping draft", error);
      return draft;
    }
  }

  async reviewBlock(
    args: Omit<TranslateBatchArgs, "blocks" | "refine" | "onPhase"> & { block: TranslationBlockInput; currentTranslation: string },
  ): Promise<{ suggestions: string[]; translatedText: string; changed: boolean }> {
    const batchArgs = { ...args, blocks: [args.block] };
    const dossierBlock = formatDossierSection(args.dossier, args.glossaryEntries, [args.block.sourceText]);
    const raw = await this.complete({
      system: [
        `You are a bilingual literary editor reviewing a single ${args.targetLanguage} translation against its source.`,
        "Report only real defects (added/dropped meaning, wrong term, register drift, translationese, broken line breaks). If accurate and natural, return empty suggestions and keep translatedText unchanged.",
        'Return valid JSON only: {"suggestions":["..."],"translatedText":"..."}.',
        dossierBlock,
      ].filter(Boolean).join("\n\n"),
      user: JSON.stringify({
        ...(args.contextBlocks?.length && { context: args.contextBlocks }),
        sourceText: args.block.sourceText,
        currentTranslation: args.currentTranslation,
      }),
      json: true,
    }, batchArgs);
    const parsed = extractStructuredPayload(raw) as { suggestions?: unknown; translatedText?: unknown };
    const suggestions = Array.isArray(parsed.suggestions)
      ? parsed.suggestions.filter((s): s is string => typeof s === "string" && !!s.trim()).map((s) => s.trim())
      : [];
    const candidate = typeof parsed.translatedText === "string" && parsed.translatedText.trim()
      ? parsed.translatedText
      : args.currentTranslation;
    const translatedText = isSimplifiedChinese(args.targetLanguage) ? deterministicGuard(candidate) : candidate;
    return { suggestions, translatedText, changed: translatedText !== args.currentTranslation };
  }

  private async complete(request: ChatRequest, args: TranslateBatchArgs): Promise<string> {
    try {
      return await this.requestStreaming(request, args);
    } catch (error) {
      if (args.signal.aborted || (error instanceof Error && "httpStatus" in error)) throw error;
      const response = await this.sendChatCompletionRequest(request, args, false);
      const json = await response.json() as { usage?: RawApiUsage; choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }> };
      recordApiUsage(args.bookId, args.model, json.usage);
      const text = responseText(json);
      if (!text.trim()) throw new Error("Non-streaming translation returned empty content.");
      return text;
    }
  }

  private async requestStreaming(request: ChatRequest, args: TranslateBatchArgs): Promise<string> {
    const response = await this.sendChatCompletionRequest(request, args, true);
    if (!response.body) throw new Error("Translation response body is empty.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let streamedText = "";
    let cumulative: boolean | undefined;
    let lastUsage: RawApiUsage | undefined;

    const consumeLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      const parsed = JSON.parse(payload) as { usage?: RawApiUsage; choices?: Array<{ delta?: { content?: string | Array<{ type?: string; text?: string }> } }> };
      if (parsed.usage) lastUsage = parsed.usage;
      const chunk = responseText(parsed, "delta");
      if (!chunk) return;
      if (!streamedText) streamedText = chunk;
      else {
        if (cumulative === undefined && streamedText.length >= 8) {
          cumulative = chunk.length > streamedText.length && chunk.startsWith(streamedText);
        }
        streamedText = cumulative ? chunk : `${streamedText}${chunk}`;
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) consumeLine(line);
    }
    buffer += decoder.decode();
    for (const line of buffer.split("\n")) consumeLine(line);
    recordApiUsage(args.bookId, args.model, lastUsage);
    if (!streamedText.trim()) throw new Error("Streaming translation returned empty content.");
    return streamedText;
  }

  private async sendChatCompletionRequest(
    request: ChatRequest,
    args: ModelConnection & { signal: AbortSignal; timeoutMs?: number },
    stream: boolean,
  ): Promise<Response> {
    const timeoutMs = args.timeoutMs ?? TRANSLATION_REQUEST_TIMEOUT_MS;
    let includeStreamUsage = stream;
    const makePayload = () => ({
      model: args.model, stream,
      ...(includeStreamUsage && { stream_options: { include_usage: true } }),
      ...(supportsCustomTemperature(args.model) && { temperature: request.temperature ?? 0.2 }),
      ...(request.json && { response_format: { type: "json_object" } }),
      messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }],
    });
    for (let attempt = 1; ; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await postChat(args.baseUrl.replace(/\/$/, ""), args.apiKey, makePayload(), AbortSignal.any([args.signal, timeoutSignal]));
      } catch (error) {
        if (timeoutSignal.aborted && !args.signal.aborted) {
          throw new Error(`Translation request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
        }
        throw error;
      }
      if (response.ok) return response;

      if (response.status === 400 && includeStreamUsage) {
        includeStreamUsage = false;
        continue;
      }

      const body = await response.text().catch(() => "");
      const failure = Object.assign(
        new Error(`Translation request failed (${response.status}): ${body || response.statusText}`),
        { httpStatus: response.status },
      );
      if (attempt >= MAX_REQUEST_ATTEMPTS || !RETRYABLE_STATUSES.has(response.status)) throw failure;
      await delay(retryDelayMs(response, attempt), args.signal);
    }
  }
}

export class TranslationOrchestrator {
  private readonly adapter = new TranslationAdapter();
  private readonly activeJobs = new Map<string, { controller: AbortController; getCurrentJob: () => TranslationJobRecord }>();
  private readonly listeners = new Map<string, Set<TranslationListener>>();

  constructor(private readonly repository: TranslationRepository = new TranslationRepository()) {}

  subscribe(jobId: string, listener: TranslationListener): () => void {
    const bucket = this.listeners.get(jobId) ?? new Set<TranslationListener>();
    bucket.add(listener);
    this.listeners.set(jobId, bucket);
    return () => {
      bucket.delete(listener);
      if (!bucket.size) this.listeners.delete(jobId);
    };
  }

  getActiveJob(jobId: string): TranslationProgressSnapshot | undefined {
    const active = this.activeJobs.get(jobId);
    return active ? toSnapshot(active.getCurrentJob()) : undefined;
  }

  private emit(jobId: string, update: TranslationBatchUpdate): void {
    for (const listener of Array.from(this.listeners.get(jobId) ?? [])) listener(update);
  }

  async translateChapter(args: TranslateChapterArgs): Promise<void> {
    const { bookId, chapterId, targetLanguage, model } = args;
    const key = { bookId, chapterId, targetLanguage };
    const jobId = translationKey(key);
    if (this.activeJobs.has(jobId)) return;
    const controller = new AbortController();
    let latestJob: TranslationJobRecord = {
      id: jobId, ...key, model, promptHash: args.promptHash?.trim() ?? "",
      totalBatches: 0, completedBatches: 0, totalBlocks: 0,
      completedBlocks: 0, failedBlocks: 0, status: "running", activeBatchIndex: 0, updatedAt: nowIso(),
    };
    this.activeJobs.set(jobId, { controller, getCurrentJob: () => latestJob });

    try {
      const promptHash = args.promptHash?.trim() ? args.promptHash : (await sha256Hex(args.prompt)).slice(0, 16);
      const stamp = { ...key, model, promptHash };

      const scopedIds = args.onlyBlockIds?.length ? new Set(args.onlyBlockIds) : undefined;
      const orderedBlocks = args.blocks.filter((b) => b.translatable && b.sourceText.trim());
      const existingSegments = await this.repository.getSegments(key);
      const existingMap = new Map(existingSegments.map((s) => [s.blockId, s]));
      const blockPositions = new Map(orderedBlocks.map((b, i) => [b.blockId, i]));
      const renderedText = new Map(
        existingSegments.filter((s) => s.status === "completed" && s.translatedText.trim()).map((s) => [s.blockId, s.translatedText]),
      );

      const mode = args.mode ?? "resume";
      const blocksToTranslate: TranslationBlockInput[] = orderedBlocks
        .filter((b) => !scopedIds || scopedIds.has(b.blockId))
        .map(({ blockId, kind, sourceText }) => ({ blockId, kind, sourceText }))
        .filter((b) => {
          if (mode === "retranslate") return true;
          const existing = existingMap.get(b.blockId);
          return !existing || (mode === "retryFailed" ? existing.status === "failed" : existing.status !== "completed");
        });

      let batches = orderBatchesByPriority(buildBatches(blocksToTranslate), args.priorityBlockId);
      if (args.maxBatches && args.maxBatches > 0) batches = batches.slice(0, args.maxBatches);
      const totalTargetBlocks = batches.reduce((sum, b) => sum + b.length, 0);
      const baseJob: TranslationJobRecord = {
        id: jobId, ...stamp, totalBatches: batches.length, completedBatches: 0, totalBlocks: totalTargetBlocks,
        completedBlocks: 0, failedBlocks: 0, status: batches.length ? "running" : "completed", activeBatchIndex: 0, updatedAt: nowIso(),
      };
      latestJob = baseJob;

      const publish = async (job: TranslationJobRecord, segments?: TranslationSegmentRecord[]) => {
        latestJob = job;
        await this.repository.saveJob(job);
        this.emit(jobId, { job: toSnapshot(job), ...(segments && { segments }) });
      };
      const makeSegment = (blockId: string, translatedText: string, error?: string): TranslationSegmentRecord => ({
        id: `${jobId}::${blockId}`, ...stamp, blockId, translatedText,
        status: translatedText ? "completed" : "failed", error: translatedText ? undefined : error, updatedAt: nowIso(),
      });

      await publish(baseJob);
      if (!batches.length) return;
      if (mode === "retranslate") {
        const clearedBlockIds = batches.flat().map((b) => b.blockId);
        for (const id of clearedBlockIds) renderedText.delete(id);
        await this.repository.deleteSegments({ ...key, blockIds: clearedBlockIds });
        this.emit(jobId, { clearedBlockIds, job: toSnapshot(baseJob) });
      }

      let completedBlocks = 0;
      let failedBlocks = 0;
      for (const [index, batch] of batches.entries()) {
        if (controller.signal.aborted) {
          await publish(cancelledJob(latestJob));
          return;
        }
        const currentJob: TranslationJobRecord = {
          ...baseJob, completedBatches: index, completedBlocks, failedBlocks, activeBatchIndex: index + 1, status: "running",
        };
        await publish(currentJob);

        try {
          const results = await this.adapter.translateBatch({
            ...args, timeoutMs: args.requestTimeoutMs, glossaryEntries: args.glossaryEntries ?? [],
            dossier: args.dossier, blocks: batch,
            contextBlocks: buildBatchContext(batch, orderedBlocks, blockPositions, renderedText),
            signal: controller.signal,
            onPhase: (phase) => {
              this.emit(jobId, { job: toSnapshot({ ...currentJob, lastError: undefined }, { phase }) });
            },
          });

          const segmentMap = new Map(results.map((r) => [r.blockId, r.translatedText]));
          const batchSegments = batch.map((b) => makeSegment(b.blockId, segmentMap.get(b.blockId) ?? "", "The model returned no translation for this block."));
          await this.repository.saveSegments(batchSegments);
          for (const s of batchSegments) if (s.translatedText.trim()) renderedText.set(s.blockId, s.translatedText);

          const batchCompleted = batchSegments.filter((s) => s.status === "completed").length;
          completedBlocks += batchCompleted;
          failedBlocks += batchSegments.length - batchCompleted;
          await publish({ ...currentJob, completedBatches: index + 1, completedBlocks, failedBlocks, lastError: undefined }, batchSegments);
        } catch (error) {
          if (controller.signal.aborted) {
            await publish(cancelledJob(latestJob));
            return;
          }
          const message = error instanceof Error ? error.message : "Unknown translation error.";
          const failedSegments = batch.map((b) => makeSegment(b.blockId, "", message));
          await this.repository.saveSegments(failedSegments);
          failedBlocks += failedSegments.length;
          await publish(
            { ...currentJob, completedBatches: index + 1, completedBlocks, failedBlocks, status: "partial", lastError: message },
            failedSegments,
          );
        }
      }
      await publish({
        ...latestJob, status: failedBlocks ? "partial" : "completed",
        lastError: failedBlocks ? "Some blocks failed to translate." : undefined,
      });
    } finally {
      this.activeJobs.delete(jobId);
    }
  }

  async cancel(jobId: string): Promise<boolean> {
    const activeJob = this.activeJobs.get(jobId);
    if (!activeJob) return false;
    activeJob.controller.abort();
    const job = cancelledJob(activeJob.getCurrentJob());
    await this.repository.saveJob(job);
    this.emit(jobId, { job: toSnapshot(job) });
    return true;
  }
}

function buildBatches(blocks: TranslationBlockInput[]): TranslationBlockInput[][] {
  const batches: TranslationBlockInput[][] = [];
  let current: TranslationBlockInput[] = [];
  let chars = 0;
  for (const block of blocks) {
    if (current.length && (current.length >= MAX_BATCH_BLOCKS || chars + block.sourceText.length > MAX_BATCH_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(block);
    chars += block.sourceText.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

export function orderBatchesByPriority(batches: TranslationBlockInput[][], priorityBlockId?: string): TranslationBlockInput[][] {
  if (!priorityBlockId || batches.length <= 1) return batches;
  const idx = batches.findIndex((b) => b.some((x) => x.blockId === priorityBlockId));
  if (idx <= 0) return batches;
  return [...batches.slice(idx), ...batches.slice(0, idx)];
}

function buildBatchContext(
  batch: TranslationBlockInput[], orderedBlocks: NormalizedBlock[], positions: Map<string, number>, renderedText: Map<string, string>,
): TranslationContextBlock[] {
  const first = positions.get(batch[0]?.blockId ?? "");
  if (first === undefined) return [];
  const context: TranslationContextBlock[] = [];
  let chars = 0;
  for (const block of orderedBlocks.slice(Math.max(0, first - CONTEXT_BLOCK_COUNT), first).reverse()) {
    chars += block.sourceText.length;
    if (context.length && chars > MAX_CONTEXT_CHARS) break;
    context.unshift({ sourceText: block.sourceText, translatedText: renderedText.get(block.blockId) });
  }
  return context;
}

const isSimplifiedChinese = (lang: string) => /chinese|中文|简体/i.test(lang) && !/traditional|繁體|繁体/i.test(lang);

export function deterministicGuard(text: string): string {
  return text
    .replace(/「/g, "“").replace(/」/g, "”")
    .replace(/『/g, "“").replace(/』/g, "”")
    .replace(/──/g, "——")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim();
}

export function formatDossierSection(dossier: BookDossier | undefined, glossaryEntries: GlossaryEntry[], texts: string[]): string {
  const sections: string[] = [];
  if (dossier) {
    const pinnedSources = new Set(glossaryEntries.filter((e) => (e.status ?? "confirmed") !== "dismissed").map((e) => e.sourceTerm.toLowerCase()));
    const unpinnedAsGlossary: GlossaryEntry[] = dossier.terms
      .filter((t) => !pinnedSources.has(t.source.toLowerCase()))
      .map((t, i) => ({
        id: `dossier::${i}`, scope: "book", sourceTerm: t.source, targetTerm: t.target, status: "confirmed", updatedAt: "",
      }));
    const dossierTerms = filterRelevantGlossary(unpinnedAsGlossary, texts);
    if (dossier.voice) sections.push(`Book Voice & Register: ${dossier.voice}`);
    if (dossierTerms.length) {
      sections.push("Book Terminology (use verbatim):\n" + dossierTerms.map((t) => `- ${t.sourceTerm} => ${t.targetTerm}`).join("\n"));
    }
    if (dossier.rules.length) {
      sections.push("Book Editorial Rules:\n" + dossier.rules.map((r) => `- ${r}`).join("\n"));
    }
  }
  const glossary = buildGlossaryPrompt(filterRelevantGlossary(glossaryEntries, texts));
  if (glossary) sections.push(glossary);
  return sections.join("\n\n");
}

function formatContextBlock(contextBlocks?: TranslationContextBlock[]): string {
  if (!contextBlocks?.length) return "";
  const lines = contextBlocks.map((c) => `SRC: ${c.sourceText}${c.translatedText ? `\nTRN: ${c.translatedText}` : ""}`);
  return `[CONTEXT]\n${lines.join("\n---\n")}\n\n`;
}

function customPromptNote(prompt: string): string {
  return prompt.trim() && prompt.trim() !== DEFAULT_PROMPT.trim() ? `\n\nAdditional user instructions:\n${prompt.trim()}` : "";
}

function buildDossierSystemPrompt(targetLanguage: string): string {
  return `You are a chief editor at a premier publishing house preparing a one-time Book Translation Dossier for a ${targetLanguage} literary translation.

Given the book's metadata (title, author, source language), optional table of contents (toc), and sampled excerpts from across the book, return valid JSON ONLY:
{
  "voice": "2 concise sentences specifying genre, historical era, setting, narrative/dialogue voice, and exact ${targetLanguage} target register",
  "terms": [{"source": "exact source term or name", "target": "canonical published ${targetLanguage} rendering"}],
  "rules": ["3 concise book-specific editorial rules (name transliteration origin, slang era, motif/callback handling)"]
}

Rules for terms and editorial rules:
- Include 8 to 20 high-value recurring terms ONLY: proper nouns (characters, nicknames, places, institutions, work titles, fictional species/artifacts) and strict domain-specific technical terms that require verbatim consistency.
- NEVER include ordinary common words, adjectives, or context-dependent everyday nouns (e.g., "products", "drawing-room", "juveniles", "incandescent").
- Use established authoritative published ${targetLanguage} translations for well-known works, historical figures, authors, places, and scientific terms.
- In "rules", NEVER ask for parenthetical annotations, footnotes, or explanations of puns or wordplay.`;
}

const DOSSIER_EXCERPT_BUDGET = 12_000;

function takeSlice(chapters: ChapterRecord[], startIdx: number, budget: number, visited: Set<number>): string[] {
  const parts: string[] = [];
  let chars = 0;
  for (let i = startIdx; i < chapters.length && chars < budget; i += 1) {
    if (visited.has(i)) continue;
    const text = chapters[i].blocks.filter((b) => b.translatable && b.sourceText.trim()).map((b) => b.sourceText.trim()).join("\n");
    if (!text) continue;
    visited.add(i);
    const header = chapters[i].title ? `## ${chapters[i].title}\n` : "";
    const chunk = (header + text).slice(0, budget - chars);
    parts.push(chunk);
    chars += chunk.length;
  }
  return parts;
}

export function buildDossierInput(chapters: ChapterRecord[], toc?: TocItem[]): { excerpt: string; toc: string[] } {
  const tocTitles: string[] = [];
  const seenTitles = new Set<string>();
  const rawTitles = toc?.length ? toc.map((t) => t.label) : chapters.map((c) => c.title);
  for (const raw of rawTitles) {
    const label = raw.trim();
    if (!label || seenTitles.has(label.toLowerCase())) continue;
    seenTitles.add(label.toLowerCase());
    tocTitles.push(label);
    if (tocTitles.length >= 60) break;
  }

  const opener = findOpeningChapter(chapters);
  const startIdx = opener ? Math.max(0, chapters.findIndex((c) => c.chapterId === opener.chapterId)) : 0;
  const remaining = chapters.length - startIdx;
  const visited = new Set<number>();
  const parts: string[] = [];

  if (remaining <= 4) {
    parts.push(...takeSlice(chapters, startIdx, DOSSIER_EXCERPT_BUDGET, visited));
  } else {
    const midIdx = startIdx + Math.floor(remaining * 0.45);
    const lateIdx = startIdx + Math.floor(remaining * 0.8);
    parts.push(...takeSlice(chapters, startIdx, 6000, visited));
    parts.push(...takeSlice(chapters, midIdx, 3000, visited));
    parts.push(...takeSlice(chapters, lateIdx, 3000, visited));
  }

  return { excerpt: parts.join("\n\n").trim().slice(0, DOSSIER_EXCERPT_BUDGET), toc: tocTitles };
}

function buildPass1Request(args: TranslateBatchArgs): ChatRequest {
  const dossierBlock = formatDossierSection(args.dossier, args.glossaryEntries, args.blocks.map((b) => b.sourceText));
  const numberedSrc = args.blocks.map((b, i) => `[${i + 1}] ${b.sourceText}`).join("\n\n");
  const system = `You are a meticulous bilingual translator producing a faithful Pass 1 ${args.targetLanguage} translation from numbered paragraphs.

Rules:
- Translate EVERY numbered paragraph [1]..[N] faithfully. Preserve every fact, concrete detail, color, action, hearsay/hedge marker, unfinished trailing ellipsis, and emotional temperature. Never add, drop, complete, or explain.
- Honor the Book Voice, Book Terminology, and Fixed Glossary verbatim and consistently.
- When a paragraph quotes or echoes a phrase from an earlier paragraph or [CONTEXT], repeat the exact same ${args.targetLanguage} wording.
- Reproduce internal line breaks within a paragraph if present.${customPromptNote(args.prompt)}

Output ONLY the translated numbered paragraphs in exact order ([1] ..., [2] ...). No commentary, no markdown fences.`;
  return {
    system,
    user: `${dossierBlock ? `${dossierBlock}\n\n` : ""}${formatContextBlock(args.contextBlocks)}[TRANSLATE]\n${numberedSrc}`,
  };
}

function buildPass2Request(args: TranslateBatchArgs, draft: TranslationBatchResult[]): ChatRequest {
  const dossierBlock = formatDossierSection(args.dossier, args.glossaryEntries, args.blocks.map((b) => b.sourceText));
  const numberedSrc = args.blocks.map((b, i) => `[${i + 1}] ${b.sourceText}`).join("\n\n");
  const numberedDraft = draft.map((d, i) => `[${i + 1}] ${d.translatedText}`).join("\n\n");
  const zhPunct = isSimplifiedChinese(args.targetLanguage)
    ? " Follow standard Simplified Chinese publishing punctuation: complete declarative sentences inside dialogue quotes must end with “。” before the closing ” (restore it when translating from Japanese unless the line ends with ？, ！, ……, or ——)."
    : "";
  const system = `You are a chief literary editor performing the final prose polish on a faithful Pass 1 ${args.targetLanguage} translation.

Rewrite EVERY paragraph that reads even slightly like a translation into effortless, natural, publication-grade ${args.targetLanguage} prose matching the exact register in the Book Voice & Register:
- Eliminate source-language syntax calques: break stacked pre-nominal modifiers, clunky passives, inanimate plural pronouns, dangling post-quote verbs, repetitive mechanical structures, raw foreign borrowings, and literal idioms with wrong cultural overtones.
- Keep dialogue crisp, spoken, and in character; keep narration rhythmic and idiomatic.

STRICT RESTRAINT GUARDRAIL:
- Recast grammar and idiom freely for natural ${args.targetLanguage}, but NEVER add adjectives, dramatic idioms, or emotional intensification the source does not have.
- NEVER drop concrete details (colors, actions, modifiers, hearsay markers), NEVER finish trailing ellipses, NEVER alter any locked term in the Book Terminology or Fixed Glossary, and NEVER break verbatim cross-paragraph echoes.
- Keep exact internal line breaks per paragraph.${zhPunct}${customPromptNote(args.prompt)}

Output ONLY the final numbered paragraphs [1]..[N] in exact order. No commentary, no markdown fences.`;
  return {
    system,
    user: `${dossierBlock ? `${dossierBlock}\n\n` : ""}${formatContextBlock(args.contextBlocks)}[SOURCE]\n${numberedSrc}\n\n[DRAFT]\n${numberedDraft}`,
  };
}

export function parseAnchored(raw: string, blocks: TranslationBlockInput[]): TranslationBatchResult[] {
  const cleaned = raw.trim().replace(/^```[^\n]*\r?\n/, "").replace(/\r?\n```$/, "").trim();
  const out = new Array<string>(blocks.length).fill("");
  const re = /(?:^|\r?\n)\[(\d+)\][ \t]*([\s\S]*?)(?=(?:\r?\n\[\d+\])|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const idx = Number(m[1]) - 1;
    if (idx >= 0 && idx < blocks.length) out[idx] = m[2].trim();
  }
  return blocks.map((b, i) => ({ blockId: b.blockId, translatedText: out[i] }));
}

function cancelledJob(job: TranslationJobRecord): TranslationJobRecord {
  return { ...job, status: "cancelled", lastError: undefined, updatedAt: nowIso() };
}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, seconds * 1000);
    const when = Date.parse(retryAfter);
    if (!Number.isNaN(when)) return Math.min(30_000, Math.max(0, when - Date.now()));
  }
  return Math.min(16_000, 1000 * 2 ** (attempt - 1));
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new DOMException("The operation was aborted.", "AbortError")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function toSnapshot(
  job: TranslationJobRecord, live?: { phase?: TranslationBatchPhase },
): TranslationProgressSnapshot {
  const { totalBatches, completedBatches, totalBlocks, completedBlocks, failedBlocks, activeBatchIndex, status, lastError } = job;
  return { totalBatches, completedBatches, totalBlocks, completedBlocks, failedBlocks, activeBatchIndex, status, lastError, ...live };
}
