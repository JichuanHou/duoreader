import type {
  GlossaryEntry,
  NormalizedBlock,
  TranslationBatchPhase,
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
  /** Reads the draft back against the source and corrects it before keeping it. */
  refine?: boolean;
  onDelta?: (value: string) => void;
  onPhase?: (phase: TranslationBatchPhase) => void;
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
  refine?: boolean;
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

/** One prepared exchange: everything a pass needs beyond the credentials. */
interface ChatRequest {
  system: string;
  user: string;
}

/** What a reading of the draft found in one block. Empty means nothing to fix. */
interface BlockSuggestions {
  blockId: string;
  suggestions: string[];
}

/** A reader pointing at one line and asking for it to be looked at again. */
export interface ReviewBlockArgs {
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLanguage: string;
  prompt: string;
  glossaryEntries: GlossaryEntry[];
  block: TranslationBlockInput;
  currentTranslation: string;
  contextBlocks?: TranslationContextBlock[];
  signal: AbortSignal;
  timeoutMs?: number;
}

export interface ReviewBlockResult {
  /** What the reading found, verbatim, so the reader can see why it changed. */
  suggestions: string[];
  translatedText: string;
  changed: boolean;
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

  /**
   * Three passes rather than one when the review is on: translate, read the
   * draft back against the source, then apply what that reading found. The
   * first pass alone is a single reading of a line with nothing to check it
   * against, and its habitual faults — a hedge firmed up, a register lifted,
   * a word the glossary had already settled — are ones a second look catches
   * cheaply, because it can see the source and the draft side by side.
   *
   * The draft is what stands. Every later pass is an improvement on something
   * already good enough to keep, so a review that fails, returns nothing
   * useful, or comes back empty for a block costs the reader nothing.
   */
  async translateBatch(args: TranslateBatchArgs): Promise<TranslationBatchResult[]> {
    args.onPhase?.("translate");
    const draft = await this.requestDraft(args);
    if (!args.refine) {
      return draft;
    }

    // Only lines that came back with text can be reviewed; a block the first
    // pass dropped is a retry, not something to critique.
    const translated = draft.filter((item) => item.translatedText.trim());
    if (!translated.length) {
      return draft;
    }

    try {
      args.onPhase?.("reflect");
      const suggestions = await this.requestReflection(args, translated);
      if (!suggestions.length) {
        return draft;
      }

      args.onPhase?.("improve");
      const improved = await this.requestImprovement(args, translated, suggestions);
      return applyImprovements(draft, improved);
    } catch (error) {
      // Stop is still Stop, even a pass and a half in.
      if (args.signal.aborted) {
        throw error;
      }
      // Anything else — an unparseable critique, a refusal, a dropped
      // connection — leaves the draft exactly as it was. Failing the batch
      // here would throw away a translation the reader can read to insist on
      // one they cannot.
      return draft;
    }
  }

  /**
   * The same reading, aimed at one line the reader picked out.
   *
   * Worth having as its own entry point because what the reviewer reports is
   * not a fixed share of what it was given: measured across batches of 1, 4,
   * 8, 12, 20 and 57 blocks, it returns one to five findings either way. It is
   * triage, and the bar it applies is relative to the batch — a line that
   * places fourth out of eight is never mentioned, and the same line alone is
   * the thing worth mentioning. Sending one line is the only way to put it
   * above the bar, and no wording of the brief substitutes: telling the
   * reviewer not to shortlist, and telling it to read the batch as continuous
   * prose, each changed nothing over four runs.
   *
   * Repeating the pass does not substitute either. Three readings of one draft
   * returned the identical three blocks; three rounds of read-and-correct
   * found four blocks in the first round and nothing new after it, rewriting
   * one block three times over.
   *
   * Unlike the batch path, a failure here is raised. The reader asked, and is
   * waiting for an answer; their translation is left untouched on the way out.
   */
  async reviewBlock(args: ReviewBlockArgs): Promise<ReviewBlockResult> {
    const batchArgs: TranslateBatchArgs = {
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      model: args.model,
      targetLanguage: args.targetLanguage,
      prompt: args.prompt,
      glossaryEntries: args.glossaryEntries,
      blocks: [args.block],
      contextBlocks: args.contextBlocks,
      signal: args.signal,
      timeoutMs: args.timeoutMs,
    };
    const draft: TranslationBatchResult[] = [
      { blockId: args.block.blockId, translatedText: args.currentTranslation },
    ];

    const critique = await this.complete(buildReflectionRequest(batchArgs, draft), batchArgs);
    const found = parseSuggestionJson(critique, draft);
    if (!found.length) {
      return { suggestions: [], translatedText: args.currentTranslation, changed: false };
    }

    const request = buildImprovementRequest(batchArgs, draft, found);
    const revised = await this.complete(request.chat, batchArgs);
    const merged = applyImprovements(draft, parseModelJson(revised, request.blocks));
    const translatedText = merged[0]?.translatedText ?? args.currentTranslation;

    return {
      suggestions: found[0]?.suggestions ?? [],
      translatedText,
      changed: translatedText !== args.currentTranslation,
    };
  }

  /**
   * A reply that will not parse is asked for again.
   *
   * The server answered 200 and the model simply wandered — echoing the input
   * fields back, or stopping mid-object — so the retry ladder for busy servers
   * does not cover it, and one wander used to fail a whole batch: six blocks
   * red in a chapter of forty-two, for one request out of seven. Sampling is
   * what produced it and sampling is what fixes it, so the same request is
   * simply sent again, with no backoff — nothing is busy — and its own budget,
   * because a request that already spent attempts waiting out a 429 should not
   * arrive here with fewer chances of being read.
   *
   * Retries cost nothing unless something is wrong: at the rate one chapter
   * showed, they add about one request to a chapter and remove roughly
   * nineteen failures in twenty. What they cannot fix is a batch whose content
   * derails the model every time, and that is why the count is on the error —
   * a failure that says it spent three attempts is a different animal from one
   * that never got a second.
   */
  private async requestDraft(args: TranslateBatchArgs): Promise<TranslationBatchResult[]> {
    for (let attempt = 1; ; attempt += 1) {
      const text = await this.complete(buildTranslationRequest(args), args, args.onDelta);
      try {
        return parseModelJson(text, args.blocks);
      } catch (error) {
        const message = error instanceof Error ? error.message : "The model's reply could not be read.";
        if (args.signal.aborted || attempt >= MAX_UNREADABLE_REPLY_ATTEMPTS) {
          throw new Error(`${message} Asked ${attempt} time${attempt === 1 ? "" : "s"}.`);
        }
      }
    }
  }

  /** What a second reading would change, per block, and nothing where it would change nothing. */
  private async requestReflection(
    args: TranslateBatchArgs,
    draft: TranslationBatchResult[],
  ): Promise<BlockSuggestions[]> {
    // No onDelta: this pass produces criticism, not the text on the page, and
    // streaming it into the reader's column would be nonsense. The request is
    // still streamed — a long reply over a proxy that times out idle
    // connections is the reason streaming is here at all.
    const text = await this.complete(buildReflectionRequest(args, draft), args);
    return parseSuggestionJson(text, draft);
  }

  /** Only the blocks the reflection had something to say about are sent again. */
  private async requestImprovement(
    args: TranslateBatchArgs,
    draft: TranslationBatchResult[],
    suggestions: BlockSuggestions[],
  ): Promise<TranslationBatchResult[]> {
    const request = buildImprovementRequest(args, draft, suggestions);
    const text = await this.complete(request.chat, args, args.onDelta);
    return parseModelJson(text, request.blocks);
  }

  /**
   * One reply, however it has to be fetched. Streaming first; a stream that
   * yields nothing readable is asked again without it.
   */
  private async complete(
    request: ChatRequest,
    args: TranslateBatchArgs,
    onDelta?: (value: string) => void,
  ): Promise<string> {
    try {
      return await this.requestStreaming(request, args, onDelta);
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
      return this.requestNonStreaming(request, args);
    }
  }

  private async requestStreaming(
    request: ChatRequest,
    args: TranslateBatchArgs,
    onDelta?: (value: string) => void,
  ): Promise<string> {
    const response = await this.sendChatCompletionRequest(request, args, true);
    if (!response.body) {
      throw new Error("Translation response body is empty.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const accumulate = createStreamAccumulator();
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
          streamedText = accumulate(chunk);
          onDelta?.(streamedText);
        }
      }
    }

    if (!streamedText.trim()) {
      throw new Error("Streaming translation returned empty content.");
    }

    return streamedText;
  }

  private async requestNonStreaming(request: ChatRequest, args: TranslateBatchArgs): Promise<string> {
    const response = await this.sendChatCompletionRequest(request, args, false);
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
    request: ChatRequest,
    args: TranslateBatchArgs,
    stream: boolean,
  ): Promise<Response> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.sendOnce(request, args, stream);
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

  private async sendOnce(
    request: ChatRequest,
    args: TranslateBatchArgs,
    stream: boolean,
  ): Promise<Response> {
    const requestBody = {
      model: args.model,
      stream,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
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
/**
 * Separate from MAX_REQUEST_ATTEMPTS, which counts trips to a server that is
 * refusing or busy. This counts replies that arrived intact and could not be
 * read. Three because the second ask clears most of them and the third nearly
 * all of what is left; a fourth would be spent almost only on batches that are
 * going to fail whatever happens.
 */
const MAX_UNREADABLE_REPLY_ATTEMPTS = 3;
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

    // A retranslate discards what it is about to redo, and does it before the
    // first request rather than block by block as answers arrive. It costs the
    // reader the old text for the length of the run — which is the trade they
    // asked for, since nobody reads a chapter while replacing all of it — and
    // it buys a figure that means something: with the old translations gone,
    // the count of blocks that have one climbs from nothing, instead of
    // sitting at 42/42 from the first moment to the last.
    //
    // Scoped to the blocks this run will redo, so redoing one block over a
    // term conflict empties that block and leaves the chapter alone.
    if (mode === "retranslate") {
      const clearedBlockIds = blocksToTranslate.map((block) => block.blockId);
      await this.repository.deleteSegments({
        bookId: args.bookId,
        chapterId: args.chapterId,
        targetLanguage: args.targetLanguage,
        blockIds: clearedBlockIds,
      });
      this.emit(jobId, { clearedBlockIds, job: toSnapshot(baseJob) });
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

        // Which of the batch's passes is in flight. The block counters do not
        // move until the last of them lands, so this is all the reader has to
        // tell a review apart from a stall.
        let phase: TranslationBatchPhase = "translate";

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
            refine: args.refine,
            signal: controller.signal,
            onPhase: (next) => {
              phase = next;
              this.emit(jobId, {
                job: toSnapshot({ ...currentJob, lastError: undefined }, { phase }),
              });
            },
            onDelta: (streamText) => {
              this.emit(jobId, {
                job: toSnapshot({ ...currentJob, lastError: undefined }, { streamText, phase }),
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
  // Compared against undefined, not truthiness: position 0 is a real position.
  // It read as "no position" before, and only came to the right answer because
  // a batch starting at the chapter's first block has nothing before it to
  // gather anyway. The case the guard is actually for is a block missing from
  // the map, where undefined would carry NaN into the slice below and hand the
  // whole chapter back as context.
  if (first === undefined) {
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

/**
 * The standing part of every system message: the reader's own prompt is left
 * out here and added by whichever pass is entitled to it.
 */
function buildStandardPreamble(args: TranslateBatchArgs, texts: string[]): string[] {
  return [
    `Target language: ${args.targetLanguage}.`,
    buildGlossaryPrompt(filterRelevantGlossary(args.glossaryEntries, texts)),
  ];
}

function buildTranslationRequest(args: TranslateBatchArgs): ChatRequest {
  return {
    system: [args.prompt, ...buildStandardPreamble(args, args.blocks.map((block) => block.sourceText))]
      .filter(Boolean)
      .join("\n\n"),
    user: JSON.stringify({
      instruction:
        "Translate every entry in 'items' and return a JSON object with a single 'items' array. Every item must include blockId and translatedText. Reproduce the newline characters of each sourceText in the matching translatedText so line breaks inside a block are preserved. Any 'context' entries are the blocks immediately before this batch, given for reference only: never translate them and never include them in the output.",
      ...(args.contextBlocks?.length ? { context: args.contextBlocks } : {}),
      items: args.blocks,
    }),
  };
}

/**
 * The critic's brief. The reader's own prompt goes in as the standard being
 * judged against rather than as the task — otherwise its closing "return
 * translatedText" would be read as this pass's own output contract — and the
 * shape this pass must return is stated last, where nothing follows it.
 */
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

function buildReflectionRequest(
  args: TranslateBatchArgs,
  draft: TranslationBatchResult[],
): ChatRequest {
  const sources = new Map(args.blocks.map((block) => [block.blockId, block.sourceText]));
  const items = draft.map((item) => ({
    blockId: item.blockId,
    sourceText: sources.get(item.blockId) ?? "",
    draftTranslation: item.translatedText,
  }));

  return {
    system: [
      REFLECTION_INSTRUCTIONS,
      ...buildStandardPreamble(args, items.map((item) => item.sourceText)),
      "The draft was written to the instructions below. Judge it against them; they are not your own task.",
      args.prompt,
      REFLECTION_OUTPUT,
    ]
      .filter(Boolean)
      .join("\n\n"),
    user: JSON.stringify({
      instruction:
        "Review every entry in 'items'. Any 'context' entries are the blocks immediately before this batch, given so you can tell whether the draft refers back correctly and stays consistent with wording already chosen: never review them and never include them in the output.",
      ...(args.contextBlocks?.length ? { context: args.contextBlocks } : {}),
      items,
    }),
  };
}

/**
 * The revision brief. Here the reader's prompt is the task itself — this pass
 * is writing the translation that gets kept — so it leads, and the rule about
 * what to do with the suggestions follows it.
 */
const IMPROVEMENT_INSTRUCTIONS = `You are producing the final version of a draft translation you already have. Each item gives you the source, the draft, and an editor's suggestions about it.

Apply the suggestions that are right. Where one would take the translation further from the source, or asks for something the source does not say, ignore it and keep the draft as it stands: the editor read quickly and can be wrong, and the rules above outrank anything suggested here.

Change only what a suggestion touches. A sentence no suggestion mentions comes back word for word as the draft has it. This is a revision, not a retranslation, and a fresh rendering of a line nobody complained about is a regression.

Return the full final text of every block you are given, not only the parts you changed.`;

function buildImprovementRequest(
  args: TranslateBatchArgs,
  draft: TranslationBatchResult[],
  suggestions: BlockSuggestions[],
): { chat: ChatRequest; blocks: TranslationBlockInput[] } {
  const notes = new Map(suggestions.map((entry) => [entry.blockId, entry.suggestions]));
  const drafted = new Map(draft.map((item) => [item.blockId, item.translatedText]));
  // Blocks nobody had anything to say about are not sent. It keeps the third
  // request to the size of the actual problem and puts the untouched lines
  // beyond reach of a rewrite.
  const blocks = args.blocks.filter((block) => notes.has(block.blockId) && drafted.has(block.blockId));
  const items = blocks.map((block) => ({
    blockId: block.blockId,
    kind: block.kind,
    sourceText: block.sourceText,
    draftTranslation: drafted.get(block.blockId) ?? "",
    suggestions: notes.get(block.blockId) ?? [],
  }));

  return {
    blocks,
    chat: {
      system: [
        args.prompt,
        ...buildStandardPreamble(args, items.map((item) => item.sourceText)),
        IMPROVEMENT_INSTRUCTIONS,
      ]
        .filter(Boolean)
        .join("\n\n"),
      user: JSON.stringify({
        instruction:
          "Revise every entry in 'items' and return a JSON object with a single 'items' array. Every item must include blockId and translatedText, holding the complete final translation of that block. Reproduce the newline characters of each sourceText in the matching translatedText. Any 'context' entries are the blocks immediately before this batch, given for reference only: never revise them and never include them in the output.",
        ...(args.contextBlocks?.length ? { context: args.contextBlocks } : {}),
        items,
      }),
    },
  };
}

/**
 * The revision wins where it produced text, the draft holds everywhere else.
 * A block the third pass dropped or returned empty keeps what it had: a
 * refinement is never allowed to leave the reader with less than the draft.
 */
function applyImprovements(
  draft: TranslationBatchResult[],
  improved: TranslationBatchResult[],
): TranslationBatchResult[] {
  const revised = new Map(
    improved
      .filter((item) => item.translatedText.trim())
      .map((item) => [item.blockId, item.translatedText]),
  );
  if (!revised.size) {
    return draft;
  }

  return draft.map((item) => ({
    blockId: item.blockId,
    translatedText: revised.get(item.blockId) ?? item.translatedText,
  }));
}

function parseSuggestionJson(
  rawText: string,
  reviewedBlocks: TranslationBatchResult[],
): BlockSuggestions[] {
  const parsed = extractStructuredPayload(rawText) as
    | { items?: Array<{ blockId?: string; suggestions?: unknown }> }
    | Array<{ blockId?: string; suggestions?: unknown }>;
  const items = Array.isArray(parsed) ? parsed : parsed.items;
  if (!items || !Array.isArray(items)) {
    throw new Error("Reflection response did not contain an items array.");
  }

  const reviewedIds = new Set(reviewedBlocks.map((block) => block.blockId));
  return items
    .map((item) => ({
      blockId: typeof item.blockId === "string" ? item.blockId : "",
      suggestions: toSuggestionList(item.suggestions),
    }))
    .filter((item) => reviewedIds.has(item.blockId) && item.suggestions.length > 0);
}

/** A critique arrives as a list, or as one remark, or as nothing at all. */
function toSuggestionList(value: unknown): string[] {
  if (typeof value === "string") {
    return value.trim() ? [value.trim()] : [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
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

/**
 * Chunks arrive as deltas from most servers and as the whole text so far from
 * a few. Which one a stream is doing is a fact about that stream, so it is
 * settled once — on the second chunk, the first that can tell them apart —
 * and held to for the rest of it.
 *
 * Deciding per chunk, as this did, cost content. A delta that happened to
 * repeat the tail of what was already there was read as a resend and dropped,
 * and in a JSON reply the commonest short chunks are exactly the repeaters:
 * a quote, a quote-comma-quote, a quote-brace. Losing one character of that
 * reply loses the whole batch, which is a lot to pay for a guess.
 *
 * No provider is known to send cumulative chunks — the branch has been here
 * since the first commit with nothing recorded behind it — but concatenating
 * one that does would produce a reply duplicated on every chunk, so the
 * capability stays.
 */
function createStreamAccumulator(): (chunk: string) => string {
  let text = "";
  let cumulative: boolean | undefined;

  return (chunk) => {
    if (!text) {
      text = chunk;
      return text;
    }

    if (cumulative === undefined) {
      cumulative = chunk.length > text.length && chunk.startsWith(text);
    }

    text = cumulative ? chunk : `${text}${chunk}`;
    return text;
  };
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

function toSnapshot(
  job: TranslationJobRecord,
  live?: { streamText?: string; phase?: TranslationBatchPhase },
): TranslationProgressSnapshot {
  return {
    totalBatches: job.totalBatches,
    completedBatches: job.completedBatches,
    totalBlocks: job.totalBlocks,
    completedBlocks: job.completedBlocks,
    failedBlocks: job.failedBlocks,
    activeBatchIndex: job.activeBatchIndex,
    status: job.status,
    lastError: job.lastError,
    streamText: live?.streamText,
    phase: live?.phase,
  };
}
