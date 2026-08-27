import type {
  GlossaryEntry,
  NormalizedBlock,
  TranslationBatchResult,
  TranslationBatchUpdate,
  TranslationBlockInput,
  TranslationJobRecord,
  TranslationProgressSnapshot,
  TranslationRunMode,
  TranslationSegmentRecord,
} from "../app/types";
import { TranslationRepository } from "../storage/repositories";
import { buildGlossaryPrompt, filterRelevantGlossary } from "./glossary";
import { nowIso, sha256Hex, translationKey } from "./utils";

interface TranslateBatchArgs {
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLanguage: string;
  prompt: string;
  glossaryEntries: GlossaryEntry[];
  blocks: TranslationBlockInput[];
  contextBlocks?: TranslationContextBlock[];
  signal: AbortSignal;
  timeoutMs?: number;
  onDelta?: (value: string) => void;
}

interface TestConnectionArgs {
  baseUrl: string;
  apiKey: string;
  model: string;
}

interface TranslateChapterArgs {
  bookId: string;
  chapterId: string;
  blocks: NormalizedBlock[];
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLanguage: string;
  prompt: string;
  promptHash?: string;
  requestTimeoutMs?: number;
  glossaryEntries?: GlossaryEntry[];
  mode?: TranslationRunMode;
  /** Restricts the run to these blocks, e.g. redoing only what a term conflict touched. */
  onlyBlockIds?: string[];
}

/**
 * Progress belongs to the job, not to whoever started it. A view that unmounts
 * mid-run and comes back can reattach by key and keep receiving updates.
 */
export type TranslationListener = (update: TranslationBatchUpdate) => void;

/** A block shown to the model for reference only, never translated. */
export interface TranslationContextBlock {
  sourceText: string;
  translatedText?: string;
}

const MAX_BATCH_CHARS = 2400;
const TRANSLATION_REQUEST_TIMEOUT_MS = 120_000;
const CONTEXT_BLOCK_COUNT = 3;
const MAX_CONTEXT_CHARS = 800;

export class TranslationAdapter {
  async testConnection(args: TestConnectionArgs): Promise<{ ok: true; message: string }> {
    const trimmedBaseUrl = args.baseUrl.trim().replace(/\/$/, "");
    const apiKey = args.apiKey.trim();
    const model = args.model.trim();

    if (!trimmedBaseUrl || !apiKey || !model) {
      throw new Error("Base URL, API key, and model are required.");
    }

    const response = await fetch(`${trimmedBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: false,
        temperature: 0,
        max_tokens: 8,
        messages: [
          {
            role: "user",
            content: "Reply with OK only.",
          },
        ],
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Connection test failed (${response.status}): ${body || response.statusText}`);
    }

    return {
      ok: true,
      message: "Connection succeeded.",
    };
  }

  async translateBatch(args: TranslateBatchArgs): Promise<TranslationBatchResult[]> {
    let streamedText: string;
    try {
      streamedText = await this.requestStreamingTranslation(args);
    } catch (error) {
      // A cancellation is not a fault to work around. The bare catch that used
      // to stand here answered the reader pressing Stop by sending the batch a
      // second time.
      if (args.signal.aborted) {
        throw error;
      }
      // A definite answer from the server is not a streaming problem, and
      // asking again without the stream only spends a second request on the
      // same refusal — after this has already backed off and retried it.
      if (error instanceof HttpResponseError) {
        throw error;
      }
      // What is left means nothing readable came back over the stream —
      // a dropped connection, or text the chunk merge could not reassemble —
      // so ask once more without it.
      const text = await this.requestNonStreamingTranslation(args);
      return parseModelJson(text, args.blocks);
    }

    return parseModelJson(streamedText, args.blocks);
  }

  private async requestStreamingTranslation(args: TranslateBatchArgs): Promise<string> {
    const response = await this.sendChatCompletionRequest(args, true);
    if (!response.body) {
      throw new Error("Translation response body is empty.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let streamedText = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) {
          continue;
        }
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") {
          continue;
        }

        const parsed = JSON.parse(payload) as {
          choices?: Array<{
            delta?: { content?: string | Array<{ type?: string; text?: string }> };
          }>;
        };
        const content = parsed.choices?.[0]?.delta?.content;
        const chunk = contentToText(content);
        if (chunk) {
          streamedText = mergeStreamContent(streamedText, chunk);
          args.onDelta?.(streamedText);
        }
      }
    }

    if (!streamedText.trim()) {
      throw new Error("Streaming translation returned empty content.");
    }

    return streamedText;
  }

  private async requestNonStreamingTranslation(args: TranslateBatchArgs): Promise<string> {
    const response = await this.sendChatCompletionRequest(args, false);
    const payload = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | Array<{ type?: string; text?: string }>;
        };
      }>;
    };
    const content = payload.choices?.[0]?.message?.content;
    const text = contentToText(content);
    if (!text.trim()) {
      throw new Error("Non-streaming translation returned empty content.");
    }
    return text;
  }

  /**
   * Sends the batch, and gives a rate limiter or a stumbling gateway a chance
   * to recover before giving up on it. One 429 used to fail 2400 characters
   * outright, and every batch of a chapter hit the same limit at the same
   * moment, so a burst could end a whole run.
   */
  private async sendChatCompletionRequest(
    args: TranslateBatchArgs,
    stream: boolean,
  ): Promise<Response> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.sendOnce(args, stream);
      if (response.ok) {
        return response;
      }

      const body = await response.text().catch(() => "");
      const failure = new HttpResponseError(
        `Translation request failed (${response.status}): ${body || response.statusText}`,
        response.status,
      );
      if (attempt >= MAX_REQUEST_ATTEMPTS || !RETRYABLE_STATUSES.has(response.status)) {
        throw failure;
      }

      await delay(retryDelayMs(response, attempt), args.signal);
    }
  }

  private async sendOnce(args: TranslateBatchArgs, stream: boolean): Promise<Response> {
    const requestBody = {
      model: args.model,
      stream,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: [
            args.prompt,
            `Target language: ${args.targetLanguage}.`,
            buildGlossaryPrompt(filterRelevantGlossary(args.glossaryEntries, args.blocks.map((block) => block.sourceText))),
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            instruction:
              "Translate every entry in 'items' and return a JSON object with a single 'items' array. Every item must include blockId and translatedText. Reproduce the newline characters of each sourceText in the matching translatedText so line breaks inside a block are preserved. Any 'context' entries are the blocks immediately before this batch, given for reference only: never translate them and never include them in the output.",
            ...(args.contextBlocks?.length ? { context: args.contextBlocks } : {}),
            items: args.blocks,
          }),
        },
      ],
    };

    const timeoutMs = args.timeoutMs ?? TRANSLATION_REQUEST_TIMEOUT_MS;
    const timeoutController = new AbortController();
    const timeoutId = window.setTimeout(() => timeoutController.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetch(`${args.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${args.apiKey}`,
        },
        body: JSON.stringify(requestBody),
        signal: combineAbortSignals(args.signal, timeoutController.signal),
      });
    } catch (error) {
      if (timeoutController.signal.aborted && !args.signal.aborted) {
        throw new Error(`Translation request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
      }
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }

    return response;
  }
}

/** An answer from the server, as opposed to never having reached it. */
class HttpResponseError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "HttpResponseError";
    this.status = status;
  }
}

/**
 * Statuses worth asking again about: the server is busy or briefly unwell,
 * not refusing. A 400 or a 401 would answer the same way every time.
 */
const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const MAX_REQUEST_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * How long to wait before asking again. A server that says Retry-After is
 * answered on its own terms; otherwise the wait doubles each time, with
 * jitter — the batches of one chapter meet a rate limit together, and
 * returning together would only meet it again.
 */
function retryDelayMs(response: Response, attempt: number): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
    }
    const until = Date.parse(header);
    if (!Number.isNaN(until)) {
      return Math.min(Math.max(0, until - Date.now()), MAX_RETRY_DELAY_MS);
    }
  }

  const backoff = Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS);
  return backoff * (0.5 + Math.random() * 0.5);
}

/** A wait the reader can interrupt; Stop should not have to outlast a backoff. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Translation cancelled.", "AbortError"));
      return;
    }

    const onAbort = (): void => {
      window.clearTimeout(timer);
      reject(new DOMException("Translation cancelled.", "AbortError"));
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class TranslationOrchestrator {
  private readonly repository = new TranslationRepository();
  private readonly adapter = new TranslationAdapter();
  private readonly activeJobs = new Map<
    string,
    {
      controller: AbortController;
      getCurrentJob: () => TranslationJobRecord;
    }
  >();
  private readonly listeners = new Map<string, Set<TranslationListener>>();

  /** Attaches to a job by key; returns the unsubscribe. Safe before it starts. */
  subscribe(jobId: string, listener: TranslationListener): () => void {
    const existing = this.listeners.get(jobId) ?? new Set<TranslationListener>();
    existing.add(listener);
    this.listeners.set(jobId, existing);

    return () => {
      const current = this.listeners.get(jobId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (!current.size) {
        this.listeners.delete(jobId);
      }
    };
  }

  /** Where a run already in flight has got to, for a view mounting mid-job. */
  getActiveJob(jobId: string): TranslationProgressSnapshot | undefined {
    const active = this.activeJobs.get(jobId);
    return active ? toSnapshot(active.getCurrentJob()) : undefined;
  }

  private emit(jobId: string, update: TranslationBatchUpdate): void {
    for (const listener of Array.from(this.listeners.get(jobId) ?? [])) {
      listener(update);
    }
  }

  async translateChapter(args: TranslateChapterArgs): Promise<void> {
    const promptHash = args.promptHash?.trim() ? args.promptHash : (await sha256Hex(args.prompt)).slice(0, 16);
    const jobId = translationKey({
      bookId: args.bookId,
      chapterId: args.chapterId,
      targetLanguage: args.targetLanguage,
    });

    const controller = new AbortController();
    const scopedBlockIds = args.onlyBlockIds?.length ? new Set(args.onlyBlockIds) : undefined;
    const allTranslatableBlocks = args.blocks
      .filter((block) => block.translatable && block.sourceText.trim())
      .filter((block) => !scopedBlockIds || scopedBlockIds.has(block.blockId))
      .map<TranslationBlockInput>((block) => ({
        blockId: block.blockId,
        kind: block.kind,
        sourceText: block.sourceText,
      }));

    const existingSegments = await this.repository.getSegments({
      bookId: args.bookId,
      chapterId: args.chapterId,
      targetLanguage: args.targetLanguage,
    });
    const existingMap = new Map(existingSegments.map((segment) => [segment.blockId, segment]));

    // Chapter order, unscoped: what precedes a batch is a fact about the
    // chapter, not about which blocks this run happens to be redoing.
    const orderedBlocks = args.blocks.filter((block) => block.translatable && block.sourceText.trim());
    const blockPositions = new Map(orderedBlocks.map((block, index) => [block.blockId, index]));
    const renderedText = new Map<string, string>();
    for (const segment of existingSegments) {
      if (segment.status === "completed" && segment.translatedText.trim()) {
        renderedText.set(segment.blockId, segment.translatedText);
      }
    }

    const mode = args.mode ?? "resume";
    const blocksToTranslate = allTranslatableBlocks.filter((block) => {
      if (mode === "retranslate") {
        return true;
      }

      const existing = existingMap.get(block.blockId);
      if (!existing) {
        return true;
      }
      if (mode === "retryFailed") {
        return existing.status === "failed";
      }
      return existing.status !== "completed";
    });

    const batches = buildBatches(blocksToTranslate);
    const baseJob: TranslationJobRecord = {
      id: jobId,
      bookId: args.bookId,
      chapterId: args.chapterId,
      targetLanguage: args.targetLanguage,
      model: args.model,
      promptHash,
      totalBatches: batches.length,
      completedBatches: 0,
      totalBlocks: blocksToTranslate.length,
      completedBlocks: 0,
      failedBlocks: 0,
      status: batches.length ? "running" : "completed",
      activeBatchIndex: 0,
      updatedAt: nowIso(),
    };
    let latestJob = baseJob;
    this.activeJobs.set(jobId, {
      controller,
      getCurrentJob: () => latestJob,
    });
    await this.repository.saveJob(baseJob);
    this.emit(jobId, { job: toSnapshot(baseJob) });

    if (!blocksToTranslate.length) {
      this.activeJobs.delete(jobId);
      return;
    }

    let completedBlocks = 0;
    let failedBlocks = 0;

    try {
      for (const [index, batch] of batches.entries()) {
        const currentJob = {
          ...baseJob,
          completedBatches: index,
          completedBlocks,
          failedBlocks,
          activeBatchIndex: index + 1,
          status: "running" as const,
        };
        latestJob = currentJob;
        await this.repository.saveJob(currentJob);
        this.emit(jobId, { job: toSnapshot(currentJob) });

        try {
          const results = await this.adapter.translateBatch({
            baseUrl: args.baseUrl,
            apiKey: args.apiKey,
            model: args.model,
            targetLanguage: args.targetLanguage,
            prompt: args.prompt,
            timeoutMs: args.requestTimeoutMs,
            glossaryEntries: args.glossaryEntries ?? [],
            blocks: batch,
            contextBlocks: buildBatchContext(batch, orderedBlocks, blockPositions, renderedText),
            signal: controller.signal,
            onDelta: (streamText) => {
              this.emit(jobId, {
                job: toSnapshot({ ...currentJob, lastError: undefined }, streamText),
              });
            },
          });

          const segmentMap = new Map(results.map((result) => [result.blockId, result.translatedText]));
          const batchSegments = batch.map<TranslationSegmentRecord>((block) => {
            const translatedText = segmentMap.get(block.blockId) ?? "";
            return {
              id: `${jobId}::${block.blockId}`,
              bookId: args.bookId,
              chapterId: args.chapterId,
              targetLanguage: args.targetLanguage,
              model: args.model,
              promptHash,
              blockId: block.blockId,
              translatedText,
              // A block the model left out is one block to retry. Marking it
              // completed with nothing in it, as this did, put it out of reach
              // of Retry failed and left a permanent hole in the chapter.
              status: translatedText ? "completed" : "failed",
              error: translatedText ? undefined : "The model returned no translation for this block.",
              updatedAt: nowIso(),
            };
          });

          await this.repository.saveSegments(batchSegments);
          for (const segment of batchSegments) {
            if (segment.translatedText.trim()) {
              renderedText.set(segment.blockId, segment.translatedText);
            }
          }
          const batchCompleted = batchSegments.filter((segment) => segment.status === "completed").length;
          completedBlocks += batchCompleted;
          failedBlocks += batchSegments.length - batchCompleted;
          const completedJob = {
            ...baseJob,
            completedBatches: index + 1,
            completedBlocks,
            failedBlocks,
            activeBatchIndex: index + 1,
            status: "running" as const,
            lastError: undefined,
          };
          latestJob = completedJob;
          await this.repository.saveJob(completedJob);
          this.emit(jobId, {
            segments: batchSegments,
            job: toSnapshot(completedJob),
          });
        } catch (error) {
          if (controller.signal.aborted) {
            const cancelledJob = {
              ...latestJob,
              status: "cancelled" as const,
              lastError: "Translation cancelled.",
            };
            latestJob = cancelledJob;
            await this.repository.saveJob(cancelledJob);
            this.emit(jobId, { job: toSnapshot(cancelledJob) });
            return;
          }

          const message = error instanceof Error ? error.message : "Unknown translation error.";
          const failedSegments = batch.map<TranslationSegmentRecord>((block) => ({
            id: `${jobId}::${block.blockId}`,
            bookId: args.bookId,
            chapterId: args.chapterId,
            targetLanguage: args.targetLanguage,
            model: args.model,
            promptHash,
            blockId: block.blockId,
            translatedText: "",
            status: "failed",
            error: message,
            updatedAt: nowIso(),
          }));
          await this.repository.saveSegments(failedSegments);
          failedBlocks += failedSegments.length;
          const failedJob = {
            ...baseJob,
            completedBatches: index + 1,
            completedBlocks,
            failedBlocks,
            activeBatchIndex: index + 1,
            status: "partial" as const,
            lastError: message,
          };
          latestJob = failedJob;
          await this.repository.saveJob(failedJob);
          this.emit(jobId, {
            segments: failedSegments,
            job: toSnapshot(failedJob),
          });
        }
      }

      const finalStatus: TranslationJobRecord["status"] = failedBlocks > 0 ? "partial" : "completed";
      const finalJob = {
        ...baseJob,
        completedBatches: batches.length,
        completedBlocks,
        failedBlocks,
        activeBatchIndex: batches.length,
        status: finalStatus,
        lastError: failedBlocks > 0 ? "Some blocks failed to translate." : undefined,
      };
      latestJob = finalJob;
      await this.repository.saveJob(finalJob);
      this.emit(jobId, { job: toSnapshot(finalJob) });
    } finally {
      this.activeJobs.delete(jobId);
    }
  }

  async cancel(jobId: string): Promise<boolean> {
    const activeJob = this.activeJobs.get(jobId);
    if (!activeJob) {
      return false;
    }

    activeJob.controller.abort();
    const cancelledJob = {
      ...activeJob.getCurrentJob(),
      status: "cancelled" as const,
      lastError: "Translation cancelled.",
    };
    await this.repository.saveJob(cancelledJob);
    this.emit(jobId, { job: toSnapshot(cancelledJob) });
    return true;
  }
}

function combineAbortSignals(...signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();

  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", abort, { once: true });
  }

  return controller.signal;
}

function buildBatches(blocks: TranslationBlockInput[]): TranslationBlockInput[][] {
  const batches: TranslationBlockInput[][] = [];
  let currentBatch: TranslationBlockInput[] = [];
  let currentChars = 0;

  for (const block of blocks) {
    const size = block.sourceText.length;
    if (currentBatch.length && currentChars + size > MAX_BATCH_CHARS) {
      batches.push(currentBatch);
      currentBatch = [];
      currentChars = 0;
    }
    currentBatch.push(block);
    currentChars += size;
  }

  if (currentBatch.length) {
    batches.push(currentBatch);
  }

  return batches;
}

/**
 * The blocks immediately before a batch, as read-only reference. A line whose
 * sense sits in the one before it — a book named a sentence earlier, a pronoun
 * pointing back, a joke set up and then landed — is invisible to a batch that
 * happens to start after it, and batch boundaries fall wherever the character
 * budget runs out. Translations already made ride along so wording chosen on
 * one side of a seam carries over to the other.
 */
function buildBatchContext(
  batch: TranslationBlockInput[],
  orderedBlocks: NormalizedBlock[],
  positions: Map<string, number>,
  renderedText: Map<string, string>,
): TranslationContextBlock[] {
  const first = positions.get(batch[0]?.blockId ?? "");
  if (!first) {
    return [];
  }

  const preceding = orderedBlocks.slice(Math.max(0, first - CONTEXT_BLOCK_COUNT), first);
  const context: TranslationContextBlock[] = [];
  let chars = 0;

  // Walked nearest-first so trimming drops the furthest block, which is the
  // one least likely to be what the batch's opening line refers to.
  for (const block of [...preceding].reverse()) {
    chars += block.sourceText.length;
    if (context.length && chars > MAX_CONTEXT_CHARS) {
      break;
    }
    context.unshift({
      sourceText: block.sourceText,
      translatedText: renderedText.get(block.blockId),
    });
  }

  return context;
}

function parseModelJson(
  rawText: string,
  requestedBlocks: TranslationBlockInput[],
): TranslationBatchResult[] {
  const parsed = extractStructuredPayload(rawText) as
    | { items?: TranslationBatchResult[] }
    | TranslationBatchResult[];
  const items = Array.isArray(parsed) ? parsed : parsed.items;
  if (!items || !Array.isArray(items)) {
    throw new Error("Model response did not contain an items array.");
  }

  // A block missing from an otherwise readable reply is not raised here. It
  // used to be, and it threw away every translation that did come back and
  // sent the whole batch again; the caller now keeps what arrived and fails
  // only what did not.
  const requestedIds = new Set(requestedBlocks.map((block) => block.blockId));
  return items
    .filter((item) => requestedIds.has(item.blockId))
    .map((item) => ({
      blockId: item.blockId,
      translatedText: item.translatedText ?? "",
    }));
}

function contentToText(
  content: string | Array<{ type?: string; text?: string }> | undefined,
): string {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("");
  }

  return "";
}

function mergeStreamContent(current: string, incoming: string): string {
  if (!current) {
    return incoming;
  }

  if (incoming.startsWith(current)) {
    return incoming;
  }

  if (current.endsWith(incoming)) {
    return current;
  }

  return `${current}${incoming}`;
}

function extractStructuredPayload(rawText: string): unknown {
  const normalized = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(normalized);
  } catch {
    const candidates = collectJsonCandidates(normalized);
    for (const candidate of candidates) {
      try {
        return JSON.parse(candidate);
      } catch {
        continue;
      }
    }
  }

  throw new Error("Model returned text that could not be parsed as JSON.");
}

function collectJsonCandidates(value: string): string[] {
  const candidates: string[] = [];
  const stack: string[] = [];
  let startIndex = -1;
  let inString = false;
  let escaping = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (inString) {
      if (escaping) {
        escaping = false;
        continue;
      }
      if (char === "\\") {
        escaping = true;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === "{" || char === "[") {
      if (!stack.length) {
        startIndex = index;
      }
      stack.push(char);
      continue;
    }

    if (char === "}" || char === "]") {
      const expected = char === "}" ? "{" : "[";
      if (stack[stack.length - 1] === expected) {
        stack.pop();
        if (!stack.length && startIndex >= 0) {
          candidates.push(value.slice(startIndex, index + 1));
          startIndex = -1;
        }
      }
    }
  }

  return candidates.sort((left, right) => right.length - left.length);
}

function toSnapshot(job: TranslationJobRecord, streamText?: string): TranslationProgressSnapshot {
  return {
    totalBatches: job.totalBatches,
    completedBatches: job.completedBatches,
    totalBlocks: job.totalBlocks,
    completedBlocks: job.completedBlocks,
    failedBlocks: job.failedBlocks,
    activeBatchIndex: job.activeBatchIndex,
    status: job.status,
    lastError: job.lastError,
    streamText,
  };
}
