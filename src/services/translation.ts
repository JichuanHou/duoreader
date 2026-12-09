import { responseText, extractStructuredPayload, postChat, type ModelConnection } from "./modelApi";
import type {
  GlossaryEntry, NormalizedBlock, TranslationBatchPhase, TranslationBatchResult, TranslationBatchUpdate,
  TranslationBlockInput, TranslationKey, TranslationJobRecord, TranslationProgressSnapshot, TranslationRunMode,
  TranslationSegmentRecord,
} from "../app/types";
import { TranslationRepository } from "../storage/repositories";
import { buildGlossaryPrompt, filterRelevantGlossary } from "./glossary";
import { nowIso, sha256Hex, translationKey } from "./utils";

interface TranslateBatchArgs extends ModelConnection {
  targetLanguage: string; prompt: string; glossaryEntries: GlossaryEntry[]; blocks: TranslationBlockInput[];
  contextBlocks?: TranslationContextBlock[]; chapterTerms?: Map<string, string>; signal: AbortSignal; timeoutMs?: number; refine?: boolean;
  onDelta?: (value: string) => void; onPhase?: (phase: TranslationBatchPhase) => void;
}

interface TranslateChapterArgs extends TranslationKey, ModelConnection {
  blocks: NormalizedBlock[]; prompt: string; promptHash?: string; requestTimeoutMs?: number;
  glossaryEntries?: GlossaryEntry[]; refine?: boolean; refineModel?: string; mode?: TranslationRunMode; onlyBlockIds?: string[];
}

export interface TranslationContextBlock { sourceText: string; translatedText?: string }
interface ChatRequest { system: string; user: string }
interface BlockSuggestions { blockId: string; suggestions: string[] }
type TranslationListener = (update: TranslationBatchUpdate) => void;

const MAX_BATCH_CHARS = 2400;
const TRANSLATION_REQUEST_TIMEOUT_MS = 120_000;
const CONTEXT_BLOCK_COUNT = 3;
const MAX_CONTEXT_CHARS = 800;
const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const MAX_REQUEST_ATTEMPTS = 3;
const MAX_UNREADABLE_REPLY_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

export class TranslationAdapter {
  async testConnection(args: ModelConnection): Promise<{ ok: true; message: string }> {
    const [baseUrl, apiKey, model] = [args.baseUrl.trim().replace(/\/$/, ""), args.apiKey.trim(), args.model.trim()];
    if (!baseUrl || !apiKey || !model) throw new Error("Base URL, API key, and model are required.");
    const response = await postChat(baseUrl, apiKey, {
      model, stream: false, temperature: 0, max_tokens: 8,
      messages: [{ role: "user", content: "Reply with OK only." }],
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Connection test failed (${response.status}): ${body || response.statusText}`);
    }
    return { ok: true, message: "Connection succeeded." };
  }

  async translateBatch(args: TranslateBatchArgs): Promise<TranslationBatchResult[]> {
    args.onPhase?.("translate");
    let draft: TranslationBatchResult[];
    for (let attempt = 1; ; attempt += 1) {
      const text = await this.complete(buildTranslationRequest(args), args, args.onDelta);
      try {
        draft = parseModelJson(text, args.blocks, args.chapterTerms);
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : "The model's reply could not be read.";
        if (args.signal.aborted || attempt >= MAX_UNREADABLE_REPLY_ATTEMPTS) {
          throw new Error(`${message} Asked ${attempt} time${attempt === 1 ? "" : "s"}.`);
        }
      }
    }
    return args.refine ? this.refineBatch(args, draft) : draft;
  }

  async refineBatch(args: TranslateBatchArgs, draft: TranslationBatchResult[]): Promise<TranslationBatchResult[]> {
    const translated = draft.filter((i) => i.translatedText.trim());
    if (!translated.length) return draft;
    try {
      args.onPhase?.("reflect");
      const suggestions = await this.requestReflection(args, translated);
      if (!suggestions.length) return draft;
      args.onPhase?.("improve");
      return applyImprovements(draft, await this.requestImprovement(args, translated, suggestions));
    } catch (error) {
      if (args.signal.aborted) throw error;
      return draft;
    }
  }

  async reviewBlock(
    args: Omit<TranslateBatchArgs, "blocks" | "refine" | "onDelta" | "onPhase"> & { block: TranslationBlockInput; currentTranslation: string },
  ): Promise<{ suggestions: string[]; translatedText: string; changed: boolean }> {
    const batchArgs = { ...args, blocks: [args.block] };
    const draft: TranslationBatchResult[] = [{ blockId: args.block.blockId, translatedText: args.currentTranslation }];
    const found = await this.requestReflection(batchArgs, draft);
    if (!found.length) return { suggestions: [], translatedText: args.currentTranslation, changed: false };
    const translatedText = applyImprovements(draft, await this.requestImprovement(batchArgs, draft, found))[0]?.translatedText ?? args.currentTranslation;
    return { suggestions: found[0]?.suggestions ?? [], translatedText, changed: translatedText !== args.currentTranslation };
  }

  private async requestReflection(args: TranslateBatchArgs, draft: TranslationBatchResult[]): Promise<BlockSuggestions[]> {
    return parseSuggestionJson(await this.complete(buildReflectionRequest(args, draft), args), draft);
  }

  private async requestImprovement(
    args: TranslateBatchArgs, draft: TranslationBatchResult[], suggestions: BlockSuggestions[],
  ): Promise<TranslationBatchResult[]> {
    const request = buildImprovementRequest(args, draft, suggestions);
    return parseModelJson(await this.complete(request.chat, args, args.onDelta), request.blocks);
  }

  private async complete(request: ChatRequest, args: TranslateBatchArgs, onDelta?: (value: string) => void): Promise<string> {
    try {
      return await this.requestStreaming(request, args, onDelta);
    } catch (error) {
      if (args.signal.aborted || (error instanceof Error && "httpStatus" in error)) throw error;
      const response = await this.sendChatCompletionRequest(request, args, false);
      const text = responseText(await response.json());
      if (!text.trim()) throw new Error("Non-streaming translation returned empty content.");
      return text;
    }
  }

  private async requestStreaming(request: ChatRequest, args: TranslateBatchArgs, onDelta?: (value: string) => void): Promise<string> {
    const response = await this.sendChatCompletionRequest(request, args, true);
    if (!response.body) throw new Error("Translation response body is empty.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let streamedText = "";
    let cumulative: boolean | undefined;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        const chunk = responseText(JSON.parse(payload), "delta");
        if (!chunk) continue;
        if (!streamedText) streamedText = chunk;
        else {
          if (cumulative === undefined) cumulative = chunk.length > streamedText.length && chunk.startsWith(streamedText);
          streamedText = cumulative ? chunk : `${streamedText}${chunk}`;
        }
        onDelta?.(streamedText);
      }
    }
    if (!streamedText.trim()) throw new Error("Streaming translation returned empty content.");
    return streamedText;
  }

  private async sendChatCompletionRequest(request: ChatRequest, args: TranslateBatchArgs, stream: boolean): Promise<Response> {
    const timeoutMs = args.timeoutMs ?? TRANSLATION_REQUEST_TIMEOUT_MS;
    const bodyPayload = {
      model: args.model, stream, temperature: 0.2, response_format: { type: "json_object" },
      messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }],
    };
    for (let attempt = 1; ; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await postChat(args.baseUrl.replace(/\/$/, ""), args.apiKey, bodyPayload, AbortSignal.any([args.signal, timeoutSignal]));
      } catch (error) {
        if (timeoutSignal.aborted && !args.signal.aborted) {
          throw new Error(`Translation request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
        }
        throw error;
      }
      if (response.ok) return response;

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

function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
    const until = Date.parse(header);
    if (!Number.isNaN(until)) return Math.min(Math.max(0, until - Date.now()), MAX_RETRY_DELAY_MS);
  }
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS) * (0.5 + Math.random() * 0.5);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abortError = () => new DOMException("Translation cancelled.", "AbortError");
    if (signal.aborted) return reject(abortError());
    const onAbort = () => { window.clearTimeout(timer); reject(abortError()); };
    const timer = window.setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const cancelledJob = (job: TranslationJobRecord): TranslationJobRecord => ({
  ...job, status: "cancelled", lastError: "Translation cancelled.",
});

export class TranslationOrchestrator {
  private readonly repository = new TranslationRepository();
  private readonly adapter = new TranslationAdapter();
  private readonly activeJobs = new Map<string, { controller: AbortController; getCurrentJob: () => TranslationJobRecord }>();
  private readonly listeners = new Map<string, Set<TranslationListener>>();

  subscribe(jobId: string, listener: TranslationListener): () => void {
    const existing = this.listeners.get(jobId) ?? new Set<TranslationListener>();
    existing.add(listener);
    this.listeners.set(jobId, existing);
    return () => {
      const current = this.listeners.get(jobId);
      if (!current) return;
      current.delete(listener);
      if (!current.size) this.listeners.delete(jobId);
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
    const promptHash = args.promptHash?.trim() ? args.promptHash : (await sha256Hex(args.prompt)).slice(0, 16);
    const { bookId, chapterId, targetLanguage, model } = args;
    const key = { bookId, chapterId, targetLanguage };
    const stamp = { ...key, model, promptHash };
    const jobId = translationKey(key);
    const controller = new AbortController();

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

    const batches = buildBatches(blocksToTranslate);
    const baseJob: TranslationJobRecord = {
      id: jobId, ...stamp, totalBatches: batches.length, completedBatches: 0, totalBlocks: blocksToTranslate.length,
      completedBlocks: 0, failedBlocks: 0, status: batches.length ? "running" : "completed", activeBatchIndex: 0, updatedAt: nowIso(),
    };
    let latestJob = baseJob;
    this.activeJobs.set(jobId, { controller, getCurrentJob: () => latestJob });

    const publish = async (job: TranslationJobRecord, segments?: TranslationSegmentRecord[]) => {
      latestJob = job;
      await this.repository.saveJob(job);
      this.emit(jobId, { job: toSnapshot(job), ...(segments && { segments }) });
    };
    const makeSegment = (blockId: string, translatedText: string, error?: string): TranslationSegmentRecord => ({
      id: `${jobId}::${blockId}`, ...stamp, blockId, translatedText,
      status: translatedText ? "completed" : "failed", error: translatedText ? undefined : error, updatedAt: nowIso(),
    });

    try {
      await publish(baseJob);
      if (!blocksToTranslate.length) return;
      if (mode === "retranslate") {
        const clearedBlockIds = blocksToTranslate.map((b) => b.blockId);
        await this.repository.deleteSegments({ ...key, blockIds: clearedBlockIds });
        this.emit(jobId, { clearedBlockIds, job: toSnapshot(baseJob) });
      }

      let completedBatches = 0;
      let completedBlocks = 0;
      let failedBlocks = 0;
      let activePhase: TranslationBatchPhase = "translate";
      const currentState = (status: TranslationJobRecord["status"] = "running", lastError?: string): TranslationJobRecord => ({
        ...baseJob, completedBatches, completedBlocks, failedBlocks,
        activeBatchIndex: Math.min(batches.length, completedBatches + 1), status, lastError, updatedAt: nowIso(),
      });

      const chapterTerms = new Map<string, string>();
      const draftsToRefine: { batch: TranslationBlockInput[]; draft: TranslationBatchResult[] }[] = [];
      for (const batch of batches) {
        if (controller.signal.aborted) break;
        try {
          const draft = await this.adapter.translateBatch({
            ...args, refine: false, timeoutMs: args.requestTimeoutMs, glossaryEntries: args.glossaryEntries ?? [],
            chapterTerms,
            blocks: batch, contextBlocks: buildBatchContext(batch, orderedBlocks, blockPositions, renderedText),
            signal: controller.signal,
          });
          if (controller.signal.aborted) break;
          const segmentMap = new Map(draft.map((r) => [r.blockId, r.translatedText]));
          const batchSegments = batch.map((b) => makeSegment(b.blockId, segmentMap.get(b.blockId) ?? "", "The model returned no translation for this block."));
          await this.repository.saveSegments(batchSegments);
          for (const s of batchSegments) if (s.translatedText.trim()) renderedText.set(s.blockId, s.translatedText);

          const batchCompleted = batchSegments.filter((s) => s.status === "completed").length;
          completedBatches += 1;
          completedBlocks += batchCompleted;
          failedBlocks += batchSegments.length - batchCompleted;
          if (args.refine && batchCompleted > 0) {
            for (const sub of splitRefineWindows(batch, draft)) draftsToRefine.push(sub);
          }
          await publish(currentState(), batchSegments);
        } catch (error) {
          if (controller.signal.aborted) break;
          const message = error instanceof Error ? error.message : "Unknown translation error.";
          const failedSegments = batch.map((b) => makeSegment(b.blockId, "", message));
          await this.repository.saveSegments(failedSegments);
          completedBatches += 1;
          failedBlocks += failedSegments.length;
          await publish(currentState("running", message), failedSegments);
        }
      }

      if (!controller.signal.aborted && draftsToRefine.length) {
        let nextRefine = 0;
        const refineWorker = async () => {
          while (!controller.signal.aborted) {
            const entry = draftsToRefine[nextRefine++];
            if (!entry) return;
            try {
              const refined = await this.adapter.refineBatch({
                ...args, model: args.refineModel?.trim() || args.model, timeoutMs: args.requestTimeoutMs, glossaryEntries: args.glossaryEntries ?? [],
                chapterTerms,
                blocks: entry.batch,
                contextBlocks: buildBidirectionalContext(entry.batch, orderedBlocks, blockPositions, renderedText),
                signal: controller.signal,
                onPhase: (next) => {
                  if (controller.signal.aborted || next === activePhase) return;
                  activePhase = next;
                  this.emit(jobId, { job: toSnapshot(currentState(), { phase: next }) });
                },
              }, entry.draft);
              if (controller.signal.aborted) return;
              const draftMap = new Map(entry.draft.map((d) => [d.blockId, d.translatedText]));
              const changed = refined
                .filter((r) => r.translatedText.trim() && r.translatedText !== draftMap.get(r.blockId))
                .map((r) => makeSegment(r.blockId, r.translatedText));
              if (changed.length) {
                await this.repository.saveSegments(changed);
                for (const s of changed) renderedText.set(s.blockId, s.translatedText);
                await publish(currentState(), changed);
              }
            } catch (error) {
              if (controller.signal.aborted) return;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, draftsToRefine.length) }, refineWorker));
      }

      if (controller.signal.aborted) {
        await publish(cancelledJob(currentState()));
        return;
      }
      await publish({
        ...currentState(failedBlocks ? "partial" : "completed", failedBlocks ? "Some blocks failed to translate." : undefined),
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
    if (current.length && chars + block.sourceText.length > MAX_BATCH_CHARS) {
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

function buildBidirectionalContext(
  batch: TranslationBlockInput[], orderedBlocks: NormalizedBlock[], positions: Map<string, number>, renderedText: Map<string, string>,
): TranslationContextBlock[] {
  const prev = buildBatchContext(batch, orderedBlocks, positions, renderedText);
  const last = positions.get(batch[batch.length - 1]?.blockId ?? "");
  if (last === undefined) return prev;
  const next: TranslationContextBlock[] = [];
  let chars = 0;
  for (const block of orderedBlocks.slice(last + 1, last + 3)) {
    chars += block.sourceText.length;
    if (next.length && chars > MAX_CONTEXT_CHARS / 2) break;
    next.push({ sourceText: block.sourceText, translatedText: renderedText.get(block.blockId) });
  }
  return [...prev, ...next];
}

function splitRefineWindows(
  batch: TranslationBlockInput[], draft: TranslationBatchResult[],
): { batch: TranslationBlockInput[]; draft: TranslationBatchResult[] }[] {
  const MAX_REFINE_BLOCKS = 12;
  const MAX_REFINE_CHARS = 2400;
  const draftMap = new Map(draft.map((d) => [d.blockId, d]));
  const windows: { batch: TranslationBlockInput[]; draft: TranslationBatchResult[] }[] = [];
  let cur: TranslationBlockInput[] = [];
  let chars = 0;
  for (const b of batch) {
    if (cur.length && (cur.length >= MAX_REFINE_BLOCKS || chars + b.sourceText.length > MAX_REFINE_CHARS)) {
      windows.push({ batch: cur, draft: cur.map((x) => draftMap.get(x.blockId) ?? { blockId: x.blockId, translatedText: "" }) });
      cur = [];
      chars = 0;
    }
    cur.push(b);
    chars += b.sourceText.length;
  }
  if (cur.length) windows.push({ batch: cur, draft: cur.map((x) => draftMap.get(x.blockId) ?? { blockId: x.blockId, translatedText: "" }) });
  return windows;
}

function buildChapterTermsPrompt(chapterTerms?: Map<string, string>): string {
  if (!chapterTerms?.size) return "";
  const lines = Array.from(chapterTerms.entries()).slice(0, 20).map(([s, t]) => `- ${s} => ${t}`);
  return ["Terms already established in earlier batches of this chapter (keep exact consistency):", ...lines].join("\n");
}

const buildStandardPreamble = (args: TranslateBatchArgs, texts: string[]) => [
  `Target language: ${args.targetLanguage}.`,
  buildGlossaryPrompt(filterRelevantGlossary(args.glossaryEntries, texts)),
  buildChapterTermsPrompt(args.chapterTerms),
];

const chatRequest = (system: string[], instruction: string, items: object[], context?: TranslationContextBlock[]): ChatRequest => ({
  system: system.filter(Boolean).join("\n\n"),
  user: JSON.stringify({ instruction, ...(context?.length && { context }), items }),
});

function buildTranslationRequest(args: TranslateBatchArgs): ChatRequest {
  return chatRequest(
    [args.prompt, ...buildStandardPreamble(args, args.blocks.map((b) => b.sourceText))],
    "Translate every entry in 'items' and return a JSON object with an 'items' array (each with blockId and translatedText) and an optional 'terms' array of key proper names or special terms you translated in this batch (each with source and target) so later batches stay consistent. Reproduce the newline characters of each sourceText in the matching translatedText. Any 'context' entries are the blocks immediately before this batch, given for reference only: never translate them and never include them in the output.",
    args.blocks, args.contextBlocks,
  );
}

const REFLECTION_INSTRUCTIONS = `You are a bilingual editor reading a draft translation against its source. You do not rewrite it. You say what a reviser should change, and nothing more.

Each item gives you a source text and the draft translation of it. Report only defects you can point at:
- meaning the draft adds, drops, weakens, or sharpens — anything the source does not say, and anything it says that the draft does not
- a term rendered against the glossary, or differently from how the same term was rendered a line earlier
- register that has drifted: speech made bookish, a hedge made firm, a mild word made emphatic, a trailing-off finished
- length and shape that have been filled out — a subject, a connective, or a closing verb supplied where the source left it out
- wording a reader of the target language would trip over, where fixing it costs nothing in fidelity
- line breaks inside the block that no longer match the source

Quote the words at issue and say what to do about them. One suggestion per defect, each one actable on its own.

Say nothing about matters of taste. A rendering that is faithful and reads naturally needs no suggestion: give that block an empty list, or leave it out. Never suggest adding explanation, annotation, a gloss, or an alternative reading — the draft is read beside the source by someone who wants the source.`;

const REFLECTION_OUTPUT = `Output:
- Return valid JSON only, shaped {"items":[{"blockId":"...","suggestions":["..."]}]}.
- Use each blockId exactly as given.
- Include only the blocks you have something to say about.
- No commentary and no markdown fences. This output shape replaces any other described above.`;

function buildReflectionRequest(args: TranslateBatchArgs, draft: TranslationBatchResult[]): ChatRequest {
  const sources = new Map(args.blocks.map((b) => [b.blockId, b.sourceText]));
  const items = draft.map((i) => ({ blockId: i.blockId, sourceText: sources.get(i.blockId) ?? "", draftTranslation: i.translatedText }));
  const system = [
    REFLECTION_INSTRUCTIONS,
    ...buildStandardPreamble(args, items.map((i) => i.sourceText)),
    "The draft was written to the instructions below. Judge it against them; they are not your own task.",
    args.prompt, REFLECTION_OUTPUT,
  ];
  return chatRequest(
    system,
    "Review every entry in 'items'. Any 'context' entries are adjacent blocks before or after this batch, given so you can tell whether the draft refers back correctly and stays consistent with wording already chosen: never review them and never include them in the output.",
    items, args.contextBlocks,
  );
}

const IMPROVEMENT_INSTRUCTIONS = `You are producing the final version of a draft translation you already have. Each item gives you the source, the draft, and an editor's suggestions about it.

Apply the suggestions that are right. Where one would take the translation further from the source, or asks for something the source does not say, ignore it and keep the draft as it stands: the editor read quickly and can be wrong, and the rules above outrank anything suggested here.

Change only what a suggestion touches. A sentence no suggestion mentions comes back word for word as the draft has it. This is a revision, not a retranslation, and a fresh rendering of a line nobody complained about is a regression.

Return the full final text of every block you are given, not only the parts you changed.`;

function buildImprovementRequest(
  args: TranslateBatchArgs, draft: TranslationBatchResult[], suggestions: BlockSuggestions[],
): { chat: ChatRequest; blocks: TranslationBlockInput[] } {
  const notes = new Map(suggestions.map((e) => [e.blockId, e.suggestions]));
  const drafted = new Map(draft.map((i) => [i.blockId, i.translatedText]));
  const blocks = args.blocks.filter((b) => notes.has(b.blockId) && drafted.has(b.blockId));
  const items = blocks.map((b) => ({
    blockId: b.blockId, kind: b.kind, sourceText: b.sourceText,
    draftTranslation: drafted.get(b.blockId) ?? "", suggestions: notes.get(b.blockId) ?? [],
  }));
  return {
    blocks,
    chat: chatRequest(
      [args.prompt, ...buildStandardPreamble(args, items.map((i) => i.sourceText)), IMPROVEMENT_INSTRUCTIONS],
      "Revise every entry in 'items' and return a JSON object with a single 'items' array. Every item must include blockId and translatedText, holding the complete final translation of that block. Reproduce the newline characters of each sourceText in the matching translatedText. Any 'context' entries are adjacent blocks given for reference only: never revise them and never include them in the output.",
      items, args.contextBlocks,
    ),
  };
}

function applyImprovements(draft: TranslationBatchResult[], improved: TranslationBatchResult[]): TranslationBatchResult[] {
  const revised = new Map(improved.filter((i) => i.translatedText.trim()).map((i) => [i.blockId, i.translatedText]));
  return revised.size ? draft.map((i) => ({ blockId: i.blockId, translatedText: revised.get(i.blockId) ?? i.translatedText })) : draft;
}

function readReplyItems<T>(text: string, kind: "Model" | "Reflection"): T[] {
  const parsed = extractStructuredPayload(text) as T[] | { items?: T[] };
  const items = Array.isArray(parsed) ? parsed : parsed.items;
  if (!Array.isArray(items)) throw new Error(`${kind} response did not contain an items array.`);
  return items;
}

function parseSuggestionJson(rawText: string, reviewedBlocks: TranslationBatchResult[]): BlockSuggestions[] {
  const reviewedIds = new Set(reviewedBlocks.map((b) => b.blockId));
  return readReplyItems<{ blockId?: string; suggestions?: unknown }>(rawText, "Reflection")
    .map((item) => {
      const list = typeof item.suggestions === "string" ? [item.suggestions] : Array.isArray(item.suggestions) ? item.suggestions : [];
      return { blockId: typeof item.blockId === "string" ? item.blockId : "", suggestions: list.map((e) => (typeof e === "string" ? e.trim() : "")).filter(Boolean) };
    })
    .filter((item) => reviewedIds.has(item.blockId) && item.suggestions.length > 0);
}

function parseModelJson(
  rawText: string, requestedBlocks: TranslationBlockInput[], chapterTerms?: Map<string, string>,
): TranslationBatchResult[] {
  const parsed = extractStructuredPayload(rawText) as TranslationBatchResult[] | { items?: TranslationBatchResult[]; terms?: { source?: string; target?: string }[] };
  if (chapterTerms && !Array.isArray(parsed) && Array.isArray(parsed.terms)) {
    for (const t of parsed.terms) {
      const s = typeof t?.source === "string" ? t.source.trim() : "";
      const v = typeof t?.target === "string" ? t.target.trim() : "";
      if (s && v && !chapterTerms.has(s)) chapterTerms.set(s, v);
    }
  }
  const items = Array.isArray(parsed) ? parsed : parsed.items;
  if (!Array.isArray(items)) throw new Error("Model response did not contain an items array.");
  const requestedIds = new Set(requestedBlocks.map((b) => b.blockId));
  return items
    .filter((i) => requestedIds.has(i.blockId))
    .map((i) => ({ blockId: i.blockId, translatedText: i.translatedText ?? "" }));
}

export function toSnapshot(
  job: TranslationJobRecord, live?: { streamText?: string; phase?: TranslationBatchPhase },
): TranslationProgressSnapshot {
  const { totalBatches, completedBatches, totalBlocks, completedBlocks, failedBlocks, activeBatchIndex, status, lastError } = job;
  return { totalBatches, completedBatches, totalBlocks, completedBlocks, failedBlocks, activeBatchIndex, status, lastError, ...live };
}
