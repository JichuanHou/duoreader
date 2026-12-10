import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DEFAULT_PROMPT, type BookDossier, type NormalizedBlock, type TranslationJobRecord, type TranslationSegmentRecord } from "../src/app/types";
import { supportsCustomTemperature } from "../src/services/modelApi";
import { TranslationAdapter, TranslationOrchestrator } from "../src/services/translation";

interface EvalBook {
  id: string;
  title: string;
  author?: string;
  lang?: string;
  genre?: string;
  blocks: NormalizedBlock[];
}

interface RubricScore {
  fidelity_restraint: number;
  register_era: number;
  literary_fluency: number;
  coherence: number;
  terminology: number;
  defects: { blockId: string; issue: string; quote: string }[];
}

interface BookEvalResult {
  id: string;
  title: string;
  lang: string;
  sourceChars: number;
  elapsedMs: number;
  requests: number;
  httpErrors: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  completedBlocks: number;
  failedBlocks: number;
  dossier: BookDossier | null;
  translations: Record<string, string>;
  rubric: RubricScore;
  totalScore: number;
  pairwise?: {
    winner: "candidate" | "baseline" | "tie";
    forward: { winner: string; margin: string; reason: string };
    swapped: { winner: string; margin: string; reason: string };
  };
}

interface EvalReport {
  timestamp: string;
  model: string;
  dossierModel: string;
  judgeModel: string;
  refine: boolean;
  targetLanguage: string;
  averageScore: number;
  totalTokens: number;
  books: BookEvalResult[];
}

function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), ".env.eval.local");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key && !(key in process.env)) process.env[key] = val;
  }
}

loadLocalEnv();

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const BASE_URL = (argValue("--base-url") ?? process.env.DUOREADER_BASE_URL ?? "https://generativelanguage.googleapis.com/v1beta/openai/").replace(/\/+$/, "");
const API_KEY = argValue("--api-key") ?? process.env.DUOREADER_API_KEY ?? "";
const MODEL = argValue("--model") ?? process.env.DUOREADER_MODEL ?? "gemini-3.8-flash";
const DOSSIER_MODEL = argValue("--dossier-model") ?? process.env.DUOREADER_DOSSIER_MODEL ?? MODEL;
const JUDGE_MODEL = argValue("--judge-model") ?? process.env.DUOREADER_JUDGE_MODEL ?? DOSSIER_MODEL;
const TARGET_LANG = argValue("--target-language") ?? process.env.DUOREADER_TARGET_LANGUAGE ?? "Chinese (Simplified)";
const DATASET_PATH = argValue("--dataset") ?? path.resolve(process.cwd(), "tests/eval-fixtures.json");
const DEFAULT_BASELINE_PATH = path.resolve(process.cwd(), "tests/eval-baseline.json");
const NO_BASELINE = process.argv.includes("--no-baseline");
const UPDATE_BASELINE = process.argv.includes("--update-baseline");
const BASELINE_PATH = NO_BASELINE
  ? undefined
  : argValue("--baseline") ?? (fs.existsSync(DEFAULT_BASELINE_PATH) ? DEFAULT_BASELINE_PATH : undefined);
const OUT_PATH = argValue("--out") ?? (UPDATE_BASELINE ? DEFAULT_BASELINE_PATH : undefined);
const NO_REFINE = process.argv.includes("--no-refine");
const SKIP_DOSSIER = process.argv.includes("--no-dossier");

if (!API_KEY) {
  console.error([
    "Missing DUOREADER_API_KEY.",
    "Usage:",
    "  DUOREADER_API_KEY=... DUOREADER_MODEL=gemini-3.8-flash DUOREADER_JUDGE_MODEL=gemini-4-neon npm run eval:translation",
    "Optional flags: --dataset <path> --baseline <prior.json> --no-baseline --update-baseline --out <result.json> --model <id> --dossier-model <id> --judge-model <id> --no-refine",
  ].join("\n"));
  process.exit(1);
}

const RUBRIC_SYSTEM = `You are a senior Chinese literary translation editor at a top publishing house (like 译林 / 人民文学出版社).
You are grading a bilingual side-by-side Chinese translation against the source text. Be strict, clinical, and calibrated:
- 9.5-10: Indistinguishable from a master human published translation; zero defects.
- 8.5-9.4: Publication-ready; crisp voice and fidelity, at most 1-2 tiny stylistic blemishes.
- 7.0-8.4: Good readable translation, but noticeable translationese, minor tone/register drift, or 2-4 fidelity slips.
- 5.0-6.9: Clearly machine-like or several fidelity/tone/coherence errors.
- <5.0: Serious mistranslations or broken output.

Grade these 5 axes (0.0 to 10.0 each, 1 decimal):
1. fidelity_restraint: Exact meaning, no added/dropped info, no over-dramatizing or supplying unfinished thoughts.
2. register_era: Matches the book's genre, historical period, and speaker voice.
3. literary_fluency: Natural, idiomatic published Chinese prose; zero translationese (翻译腔).
4. coherence: Cross-block flow, pronoun/speaker continuity, callbacks across batch seams.
5. terminology: Consistent rendering of character names, places, and special terms across all blocks.

Return JSON ONLY:
{
  "fidelity_restraint": number,
  "register_era": number,
  "literary_fluency": number,
  "coherence": number,
  "terminology": number,
  "defects": [{"blockId": string, "issue": string, "quote": string}]
}`;

const PAIRWISE_SYSTEM = `You are a senior Chinese literary translation editor comparing two translations (A and B) of the exact same source excerpt.
Judge strictly on publication quality: fidelity & restraint (no added/dropped meaning or over-dramatizing), genre/era register, natural published Chinese prose (no translationese), cross-block coherence, and terminology consistency.
Return JSON ONLY:
{"winner": "A" | "B" | "tie", "margin": "clear" | "slight" | "none", "reason": "concise 1-2 sentence explanation"}`;

let stats = { requests: 0, httpErrors: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
const origFetch = globalThis.fetch;

function resetStats() {
  stats = { requests: 0, httpErrors: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!url.includes("/chat/completions")) return origFetch(input, init);
  stats.requests += 1;
  if (typeof init?.body === "string") {
    try {
      const bodyObj = JSON.parse(init.body) as Record<string, unknown>;
      if (bodyObj.stream && !bodyObj.stream_options) {
        bodyObj.stream_options = { include_usage: true };
        init = { ...init, body: JSON.stringify(bodyObj) };
      }
    } catch {}
  }
  const res = await origFetch(input, init);
  if (!res.ok) { stats.httpErrors += 1; return res; }
  const clone = res.clone();
  const ctype = res.headers.get("content-type") ?? "";
  if (ctype.includes("text/event-stream")) {
    clone.text().then((raw) => {
      let lastUsage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null = null;
      for (const line of raw.split("\n")) {
        const t = line.trim();
        if (!t.startsWith("data:") || t === "data: [DONE]") continue;
        try {
          const parsed = JSON.parse(t.slice(5)) as { usage?: typeof lastUsage };
          if (parsed?.usage) lastUsage = parsed.usage;
        } catch {}
      }
      if (lastUsage) {
        stats.promptTokens += lastUsage.prompt_tokens ?? 0;
        stats.completionTokens += lastUsage.completion_tokens ?? 0;
        stats.totalTokens += lastUsage.total_tokens ?? 0;
      }
    }).catch(() => {});
  } else {
    clone.json().then((parsed: { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } }) => {
      if (parsed?.usage) {
        stats.promptTokens += parsed.usage.prompt_tokens ?? 0;
        stats.completionTokens += parsed.usage.completion_tokens ?? 0;
        stats.totalTokens += parsed.usage.total_tokens ?? 0;
      }
    }).catch(() => {});
  }
  return res;
};

async function judgeCall<T>(system: string, user: string): Promise<T> {
  const res = await origFetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: JUDGE_MODEL,
      ...(supportsCustomTemperature(JUDGE_MODEL) && { temperature: 0 }),
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
  });
  if (!res.ok) throw new Error(`Judge HTTP ${res.status}: ${await res.text()}`);
  const data = await res.json() as { choices?: { message?: { content?: string } }[] };
  const text = data.choices?.[0]?.message?.content ?? "";
  return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim()) as T;
}

function sumRubric(r: RubricScore): number {
  return Number((r.fidelity_restraint + r.register_era + r.literary_fluency + r.coherence + r.terminology).toFixed(1));
}

async function evalBook(book: EvalBook, baselineBook?: BookEvalResult): Promise<BookEvalResult> {
  resetStats();
  const adapter = new TranslationAdapter();
  const segMap = new Map<string, TranslationSegmentRecord>();
  const mockRepo = {
    getSegments: async () => Array.from(segMap.values()),
    saveSegments: async (segs: TranslationSegmentRecord[]) => { for (const s of segs) segMap.set(s.blockId, s); },
    saveJob: async (_job: TranslationJobRecord) => {},
    deleteSegments: async () => {},
  };
  const orchestrator = new TranslationOrchestrator();
  (orchestrator as unknown as { repository: typeof mockRepo }).repository = mockRepo;

  const t0 = performance.now();
  let dossier: BookDossier | null = null;
  if (!SKIP_DOSSIER) {
    const excerpt = book.blocks.map((b) => b.sourceText).join("\n\n").slice(0, 4500);
    dossier = await adapter.buildBookDossier({
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      model: DOSSIER_MODEL,
      title: book.title,
      author: book.author ?? "Unknown",
      sourceLanguage: book.lang ?? "unknown",
      targetLanguage: TARGET_LANG,
      excerpt,
      signal: new AbortController().signal,
    });
  }

  await orchestrator.translateChapter({
    bookId: book.id,
    chapterId: "eval-ch",
    targetLanguage: TARGET_LANG,
    baseUrl: BASE_URL,
    apiKey: API_KEY,
    model: MODEL,
    prompt: DEFAULT_PROMPT,
    promptHash: "eval",
    blocks: book.blocks,
    glossaryEntries: [],
    dossier: dossier ?? undefined,
    refine: !NO_REFINE,
  });
  const elapsedMs = Math.round(performance.now() - t0);
  await new Promise((r) => setTimeout(r, 150));

  const translations: Record<string, string> = {};
  let completedBlocks = 0;
  let failedBlocks = 0;
  for (const b of book.blocks) {
    const seg = segMap.get(b.blockId);
    if (seg?.status === "completed" && seg.translatedText) {
      completedBlocks += 1;
      translations[b.blockId] = seg.translatedText;
    } else if (seg?.status === "failed") {
      failedBlocks += 1;
    }
  }

  const pairedLines = book.blocks.map((b) => `[${b.blockId}]\nSRC: ${b.sourceText}\nTGT: ${translations[b.blockId] ?? "<MISSING>"}`).join("\n\n");
  const rubric = await judgeCall<RubricScore>(
    RUBRIC_SYSTEM,
    `Book: ${book.title} (${book.genre ?? "general"}, source lang: ${book.lang ?? "unknown"})\n\n${pairedLines}`,
  );

  let pairwise: BookEvalResult["pairwise"];
  if (baselineBook) {
    const formatAB = (aMap: Record<string, string>, bMap: Record<string, string>) =>
      book.blocks.map((b) => `[${b.blockId}]\nSRC: ${b.sourceText}\nA: ${aMap[b.blockId] ?? "<MISSING>"}\nB: ${bMap[b.blockId] ?? "<MISSING>"}`).join("\n\n");
    const [forward, swapped] = await Promise.all([
      judgeCall<{ winner: string; margin: string; reason: string }>(
        PAIRWISE_SYSTEM,
        `Book: ${book.title}\n\n${formatAB(translations, baselineBook.translations)}`,
      ),
      judgeCall<{ winner: string; margin: string; reason: string }>(
        PAIRWISE_SYSTEM,
        `Book: ${book.title}\n\n${formatAB(baselineBook.translations, translations)}`,
      ),
    ]);
    const candWins = (forward.winner === "A" ? 1 : 0) + (swapped.winner === "B" ? 1 : 0);
    const baseWins = (forward.winner === "B" ? 1 : 0) + (swapped.winner === "A" ? 1 : 0);
    pairwise = {
      winner: candWins > baseWins ? "candidate" : baseWins > candWins ? "baseline" : "tie",
      forward,
      swapped,
    };
  }

  const sourceChars = book.blocks.reduce((sum, b) => sum + b.sourceText.length, 0);
  return {
    id: book.id,
    title: book.title,
    lang: book.lang ?? "unknown",
    sourceChars,
    elapsedMs,
    requests: stats.requests,
    httpErrors: stats.httpErrors,
    promptTokens: stats.promptTokens,
    completionTokens: stats.completionTokens,
    totalTokens: stats.totalTokens,
    completedBlocks,
    failedBlocks,
    dossier,
    translations,
    rubric,
    totalScore: sumRubric(rubric),
    pairwise,
  };
}

async function main() {
  const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, "utf8")) as EvalBook[];
  const baselineReport = BASELINE_PATH ? (JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as EvalReport) : undefined;
  const baselineById = new Map(baselineReport?.books.map((b) => [b.id, b]) ?? []);

  console.log(`Evaluating ${dataset.length} books | model=${MODEL} | dossier=${SKIP_DOSSIER ? "off" : DOSSIER_MODEL} | refine=${!NO_REFINE} | judge=${JUDGE_MODEL}`);
  const results: BookEvalResult[] = [];
  for (const book of dataset) {
    const res = await evalBook(book, baselineById.get(book.id));
    results.push(res);
    const r = res.rubric;
    const ab = res.pairwise ? ` | A/B=${res.pairwise.winner}` : "";
    console.log(
      `  ${res.id.padEnd(18)} ${res.totalScore.toFixed(1)}/50 `
      + `(fid=${r.fidelity_restraint} reg=${r.register_era} flu=${r.literary_fluency} coh=${r.coherence} term=${r.terminology}) `
      + `| tok=${res.totalTokens} | ${res.elapsedMs}ms | fail=${res.failedBlocks}${ab}`,
    );
  }

  const averageScore = Number((results.reduce((s, r) => s + r.totalScore, 0) / Math.max(1, results.length)).toFixed(2));
  const totalTokens = results.reduce((s, r) => s + r.totalTokens, 0);
  const report: EvalReport = {
    timestamp: new Date().toISOString(),
    model: MODEL,
    dossierModel: SKIP_DOSSIER ? "disabled" : DOSSIER_MODEL,
    judgeModel: JUDGE_MODEL,
    refine: !NO_REFINE,
    targetLanguage: TARGET_LANG,
    averageScore,
    totalTokens,
    books: results,
  };

  const delta = baselineReport
    ? ` (${averageScore >= baselineReport.averageScore ? "+" : ""}${(averageScore - baselineReport.averageScore).toFixed(2)} vs baseline ${baselineReport.averageScore.toFixed(2)})`
    : "";
  console.log(`\nSummary: avg=${averageScore.toFixed(2)}/50${delta} | totalTokens=${totalTokens} | failedBlocks=${results.reduce((s, r) => s + r.failedBlocks, 0)}`);
  if (OUT_PATH) {
    fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
    console.log(`Saved report to ${OUT_PATH}`);
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
