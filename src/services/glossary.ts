import type {
  ChapterRecord,
  GlossaryEntry,
  GlossaryScope,
  TermOrigin,
  TermStatus,
  TranslationSegmentRecord,
} from "../app/types";

export interface ParsedGlossaryLine {
  sourceTerm: string;
  targetTerm: string;
  note?: string;
}

export interface GlossaryConflict {
  sourceTerm: string;
  expectedTargetTerm: string;
  matchedCount: number;
  mismatchedCount: number;
  observedTerms: string[];
  blockIds: string[];
  example: string;
}

/** Entries stored before status existed were all hand-entered. */
export function termStatus(entry: GlossaryEntry): TermStatus {
  return entry.status ?? "confirmed";
}

export function parseGlossaryText(input: string): ParsedGlossaryLine[] {
  return input
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .reduce<ParsedGlossaryLine[]>((entries, line) => {
      const [pair, note] = line.split("|", 2).map((part) => part.trim());
      const separator = pair.includes("=") ? "=" : pair.includes("=>") ? "=>" : null;
      if (!separator) {
        return entries;
      }
      const [sourceTerm, targetTerm] = pair.split(separator, 2).map((part) => part.trim());
      if (!sourceTerm || !targetTerm) {
        return entries;
      }
      entries.push({
        sourceTerm,
        targetTerm,
        note: note || undefined,
      });
      return entries;
    }, []);
}

export function serializeGlossaryText(entries: GlossaryEntry[]): string {
  return entries
    .sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm))
    .map((entry) =>
      entry.note ? `${entry.sourceTerm} = ${entry.targetTerm} | ${entry.note}` : `${entry.sourceTerm} = ${entry.targetTerm}`,
    )
    .join("\n");
}

export function createGlossaryEntries(input: {
  lines: ParsedGlossaryLine[];
  scope: GlossaryScope;
  bookId?: string;
  targetLanguage: string;
  now: string;
}): GlossaryEntry[] {
  const deduped = new Map<string, ParsedGlossaryLine>();
  for (const line of input.lines) {
    deduped.set(line.sourceTerm.toLowerCase(), line);
  }

  return Array.from(deduped.values()).map((line) => ({
    id: glossaryEntryId(input.scope, line.sourceTerm, input.bookId, input.targetLanguage),
    scope: input.scope,
    bookId: input.bookId,
    sourceTerm: line.sourceTerm,
    targetTerm: line.targetTerm,
    targetLanguage: input.targetLanguage,
    note: line.note,
    status: "confirmed" as const,
    origin: "manual" as const,
    updatedAt: input.now,
  }));
}

export function createTermEntry(input: {
  sourceTerm: string;
  targetTerm: string;
  bookId: string;
  targetLanguage: string;
  status: TermStatus;
  origin: TermOrigin;
  note?: string;
  category?: GlossaryEntry["category"];
  aliases?: string[];
  alternateTargetTerm?: string;
  chapterId?: string;
  now: string;
}): GlossaryEntry {
  return {
    id: glossaryEntryId("book", input.sourceTerm, input.bookId, input.targetLanguage),
    scope: "book",
    bookId: input.bookId,
    sourceTerm: input.sourceTerm.trim(),
    targetTerm: input.targetTerm.trim(),
    targetLanguage: input.targetLanguage,
    note: input.note,
    status: input.status,
    origin: input.origin,
    category: input.category,
    aliases: input.aliases,
    alternateTargetTerm: input.alternateTargetTerm,
    chapterId: input.chapterId,
    updatedAt: input.now,
  };
}

/** Kept in step with UNSPACED_SCRIPT, minus the Latin range ids already use. */
const UNSPACED_SCRIPT_ID_SAFE =
  /[^a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/giu;

/** The language is part of the key: the same name needs a different word per language. */
export function glossaryEntryId(
  scope: GlossaryScope,
  sourceTerm: string,
  bookId: string | undefined,
  targetLanguage: string,
): string {
  // Same blindness as the old boundary test: every kana character was punched
  // out, collapsing やばい and エモい to one id. Latin is left exactly as it
  // was — widening it would move the ids of entries already stored.
  const normalize = (value: string) =>
    value.trim().toLowerCase().replace(UNSPACED_SCRIPT_ID_SAFE, "-");
  return [scope, bookId ?? "shared", normalize(targetLanguage) || "any", normalize(sourceTerm)].join("::");
}

/**
 * Narrows a stored set to one target language, preferring a language-tagged
 * entry over an untagged legacy one for the same term so the two never show
 * up as duplicate rows.
 */
export function selectForLanguage(entries: GlossaryEntry[], targetLanguage: string): GlossaryEntry[] {
  const byTerm = new Map<string, GlossaryEntry>();
  for (const entry of entries) {
    if (entry.targetLanguage && entry.targetLanguage !== targetLanguage) {
      continue;
    }
    const key = entry.sourceTerm.toLowerCase();
    const existing = byTerm.get(key);
    if (!existing || (!existing.targetLanguage && entry.targetLanguage)) {
      byTerm.set(key, entry);
    }
  }
  return Array.from(byTerm.values());
}

/**
 * Drops proposals raised by other chapters. An unreviewed guess is only
 * meaningful beside the text that produced it: carried forward it would clutter
 * the panel with names the reader never met and quietly fix their wording in a
 * chapter where nobody agreed to it. Confirming or dismissing one clears the
 * chapter and makes it apply to the whole book; entries written before this
 * field existed carry no chapter and keep applying everywhere.
 */
export function selectForChapter(
  entries: GlossaryEntry[],
  chapterId: string | undefined,
): GlossaryEntry[] {
  return entries.filter(
    (entry) => termStatus(entry) !== "proposed" || !entry.chapterId || entry.chapterId === chapterId,
  );
}

/** Only terms the reader has not rejected steer a translation. */
export function activeGlossaryEntries(entries: GlossaryEntry[]): GlossaryEntry[] {
  return entries.filter((entry) => termStatus(entry) !== "dismissed" && entry.targetTerm.trim());
}

function words(value: string): string[] {
  return value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Keeps the other forms a name actually takes — "Breuer" for "Josef Breuer",
 * "Professor Nietzsche" for "Friedrich Nietzsche" — and drops derivations that
 * are not the name at all, like "Viennese" for "Vienna". Sharing a whole word
 * separates the two.
 */
export function usableAliases(entry: GlossaryEntry): string[] {
  const own = new Set(words(entry.sourceTerm));
  return (entry.aliases ?? [])
    .map((alias) => alias.trim())
    .filter(
      (alias) =>
        alias &&
        alias.toLowerCase() !== entry.sourceTerm.toLowerCase() &&
        words(alias).some((word) => own.has(word)),
    );
}

/** True when a passage names the entry, under its own name or another form. */
export function entryMentioned(entry: GlossaryEntry, haystack: string): boolean {
  return (
    containsSourceTerm(haystack, entry.sourceTerm) ||
    usableAliases(entry).some((alias) => containsSourceTerm(haystack, alias))
  );
}

/**
 * Picks the terms a batch actually mentions, counting the short forms too: a
 * page that only ever says "Breuer" still needs the "Josef Breuer" entry, and
 * missing that is what let the same character be rendered two ways.
 */
export function filterRelevantGlossary(entries: GlossaryEntry[], blockTexts: string[]): GlossaryEntry[] {
  const active = activeGlossaryEntries(entries);
  if (!active.length) {
    return [];
  }

  const haystack = blockTexts.join("\n");
  return active.filter((entry) => entryMentioned(entry, haystack));
}

export function buildGlossaryPrompt(entries: GlossaryEntry[]): string {
  if (!entries.length) {
    return "";
  }

  const lines = entries.map((entry) => {
    const aliases = usableAliases(entry);
    // Deliberately not a mapping of its own: which character a bare surname
    // refers to is a question only the surrounding text can answer.
    const also = aliases.length ? ` [also appears as: ${aliases.join(", ")}]` : "";
    // entry.note stays out. It is a description for the reader, written by the
    // model or copied from Wikidata, and feeding the model's own prose back to
    // it costs tokens and can reinforce a spelling the glossary is correcting.
    return `- ${entry.sourceTerm} => ${entry.targetTerm}${also}`;
  });

  return [
    "Fixed glossary entries. You must use these translations exactly and consistently whenever the source term appears.",
    "Where an entry lists other forms it appears as, render those consistently with the entry — a surname on its own keeps the same characters it has inside the full name.",
    ...lines,
  ].join("\n");
}

/**
 * Finds terms whose translation in the current chapter ignored the agreed
 * wording, and records which blocks to redo so the reader can fix them in place.
 */
export function detectGlossaryConflicts(
  entries: GlossaryEntry[],
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): GlossaryConflict[] {
  if (!chapter) {
    return [];
  }

  const findings: GlossaryConflict[] = [];
  for (const entry of activeGlossaryEntries(entries)) {
    let matchedCount = 0;
    const blockIds: string[] = [];
    const observed = new Map<string, number>();
    let example = "";
    const aliases = usableAliases(entry);

    for (const block of chapter.blocks) {
      if (!block.sourceText) {
        continue;
      }
      const byName = containsSourceTerm(block.sourceText, entry.sourceTerm);
      const byAlias = !byName && aliases.some((alias) => containsSourceTerm(block.sourceText, alias));
      if (!byName && !byAlias) {
        continue;
      }
      const translation = segmentsByBlockId[block.blockId];
      if (!translation?.translatedText) {
        continue;
      }

      // A passage saying only "Breuer" should not be required to spell out
      // 约瑟夫·布罗伊尔; any part of the agreed rendering settles it.
      const satisfied = byName
        ? translation.translatedText.includes(entry.targetTerm)
        : scriptRuns(entry.targetTerm, 2).some((run) => translation.translatedText.includes(run));
      if (satisfied) {
        matchedCount += 1;
        continue;
      }

      blockIds.push(block.blockId);
      if (!example) {
        example = translation.translatedText.slice(0, 140);
      }

      for (const term of findRenderingVariants(entry.targetTerm, translation.translatedText)) {
        observed.set(term, (observed.get(term) ?? 0) + 1);
      }
    }

    if (!blockIds.length) {
      continue;
    }

    findings.push({
      sourceTerm: entry.sourceTerm,
      expectedTargetTerm: entry.targetTerm,
      matchedCount,
      mismatchedCount: blockIds.length,
      // A two-character name allows an edit distance of one, which is half of
      // it, so a window sharing either character qualifies: 望莎 out of
      // 希望莎乐美 looks exactly like 伯莎 does. A real variant recurs;
      // incidental ones do not, so prefer those seen more than once.
      observedTerms: pickObservedVariants(observed),
      blockIds,
      example,
    });
  }

  return findings.sort((left, right) => right.mismatchedCount - left.mismatchedCount);
}

export interface TermContradiction {
  /** The source word the entries share, e.g. a surname. */
  word: string;
  entries: GlossaryEntry[];
}

/**
 * Finds terms that disagree with each other. "Josef Breuer => 约瑟夫·布罗伊尔"
 * beside "Frau Breuer => 布洛伊尔夫人" spells the same surname two ways, and no
 * amount of retranslating fixes that — which of the two is right is an
 * editorial decision, so it is put to the reader rather than guessed at.
 */
export function detectTermContradictions(entries: GlossaryEntry[]): TermContradiction[] {
  const active = activeGlossaryEntries(entries);
  const byWord = new Map<string, GlossaryEntry[]>();

  for (const entry of active) {
    // A word only matters if it can stand for the entry on its own.
    const candidates = new Set([...words(entry.sourceTerm), ...usableAliases(entry).flatMap(words)]);
    for (const word of candidates) {
      if (word.length < 2) {
        continue;
      }
      byWord.set(word, [...(byWord.get(word) ?? []), entry]);
    }
  }

  const found: TermContradiction[] = [];
  for (const [word, group] of byWord) {
    if (group.length < 2) {
      continue;
    }
    const disagreeing = group.filter((entry) =>
      group.some((other) => other !== entry && areNearVariants(entry.targetTerm, other.targetTerm)),
    );
    if (disagreeing.length > 1) {
      found.push({ word, entries: disagreeing });
    }
  }

  return found.sort((left, right) => left.word.localeCompare(right.word));
}

/**
 * Two renderings that are almost the same are two spellings of one name;
 * two that are entirely different are simply different words, and entries
 * sharing a title like "Frau" are expected to differ.
 */
function areNearVariants(left: string, right: string): boolean {
  for (const a of scriptRuns(left, 3)) {
    for (const b of scriptRuns(right, 3)) {
      const length = Math.min(a.length, b.length);
      if (length < 3) {
        continue;
      }
      const distance = editDistance(a.slice(0, length), b.slice(0, length));
      if (distance > 0 && distance <= Math.floor(length / 3)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The parts of a rendering either side of a separator, so 弗里德里希·尼采 can be
 * satisfied by 尼采 alone. minLength differs by use: comparing two renderings
 * for near-equality needs enough characters to be meaningful, while checking
 * whether a name was used at all must accept two-character names.
 */
function scriptRuns(value: string, minLength: number): string[] {
  return value.split(/[^\p{L}\p{N}]+/u).filter((run) => run.length >= minLength);
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

/**
 * Best guess at how a selected source term was rendered, used to prefill the
 * add-term popover. Contrastive rather than frequency-based: the rendering of
 * a name is what recurs in the passages naming it and is absent from the rest,
 * which is what separates 布洛伊尔 from 医生.
 */
export function guessTargetTermInContext(
  sourceTerm: string,
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): string | undefined {
  if (!chapter || !sourceTerm.trim()) {
    return undefined;
  }

  const naming: string[] = [];
  const rest: string[] = [];
  for (const block of chapter.blocks) {
    const translated = segmentsByBlockId[block.blockId]?.translatedText;
    if (!translated) {
      continue;
    }
    if (block.sourceText && containsSourceTerm(block.sourceText, sourceTerm)) {
      naming.push(translated);
    } else {
      rest.push(translated);
    }
  }

  if (!naming.length) {
    return undefined;
  }

  const elsewhere = rest.join("\n");
  const counts = new Map<string, number>();
  for (const text of naming) {
    for (const candidate of substrings(text, 2, 6)) {
      counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
    }
  }

  const required = Math.max(2, Math.ceil(naming.length * 0.6));
  const viable = Array.from(counts.entries()).filter(
    ([candidate, hits]) => hits >= required && !elsewhere.includes(candidate),
  );
  if (!viable.length) {
    return undefined;
  }

  // A fragment of a name is as frequent as the name itself — 伊尔 rides along
  // with both 布洛伊尔 and 布罗伊尔 — so among the near-best, take the longest.
  const best = Math.max(...viable.map(([, hits]) => hits));
  return viable
    .filter(([, hits]) => hits >= best * 0.8)
    .sort((left, right) => right[0].length - left[0].length || right[1] - left[1])[0][0];
}

/**
 * Asked of the whole term, not of its first character. The old test was
 * "does it start with a Han ideograph", which 推し passes and やばい does not —
 * so a kana term fell through to the word-boundary branch, where the Japanese
 * on either side of it counts as letters and the lookarounds can never
 * succeed. Such a term could be stored, shown, and never once matched.
 * Han here also covers the rarer ideographs that the \u4e00-\u9fff range
 * left out. Scripts that space their words, Latin included, are unaffected.
 */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function containsSourceTerm(text: string, sourceTerm: string): boolean {
  const escaped = sourceTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // These scripts run words together with no separator, so a boundary would
  // never match inside them.
  if (UNSPACED_SCRIPT.test(sourceTerm)) {
    return new RegExp(escaped).test(text);
  }

  // \b only knows [A-Za-z0-9_], so a name ending in an accent (Salomé) was
  // never found. Letter/number lookarounds treat it as the letter it is.
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(text);
}

/**
 * The wording a passage used where the agreed one was expected — 布洛伊尔 where
 * the glossary says 布罗伊尔. Searching for near-spellings of a known term beats
 * guessing which words in a sentence were names, which is what the old
 * "any 2-8 Chinese characters" scan did: it was greedy, so it only ever
 * produced 8-character sentence fragments.
 */
export function findRenderingVariants(expected: string, text: string): string[] {
  const found = new Set<string>();

  // The whole term as well as its parts: 露·莎乐美 differs from 路·莎乐美 only in
  // a one-character run, which is too short to search for on its own.
  const units = Array.from(new Set([expected, ...scriptRuns(expected, 2)])).filter(
    (unit) => unit.length >= 2,
  );

  for (const run of units) {
    const tolerance = Math.max(1, Math.floor(run.length / 3));
    for (let index = 0; index + run.length <= text.length; index += 1) {
      const window = text.slice(index, index + run.length);
      if (window === run || SENTENCE_BREAK.test(window)) {
        continue;
      }
      const distance = editDistance(window, run);
      if (distance > 0 && distance <= tolerance) {
        found.add(window);
      }
    }
  }

  return Array.from(found);
}

function pickObservedVariants(observed: Map<string, number>): string[] {
  const ranked = Array.from(observed.entries()).sort((left, right) => right[1] - left[1]);
  const repeated = ranked.filter(([, hits]) => hits > 1);
  return (repeated.length ? repeated : ranked.slice(0, 1)).map(([term]) => term).slice(0, 3);
}

/** A variant must sit inside one phrase, not straddle a sentence boundary. */
const SENTENCE_BREAK = /[\s·・‧、。，；：！？…—“”‘’"'()（）\[\]【】]/u;

/** Every substring within the given lengths, for contrastive scoring. */
function substrings(text: string, minLength: number, maxLength: number): Set<string> {
  const result = new Set<string>();
  for (const run of scriptRuns(text, minLength)) {
    for (let length = minLength; length <= Math.min(maxLength, run.length); length += 1) {
      for (let index = 0; index + length <= run.length; index += 1) {
        result.add(run.slice(index, index + length));
      }
    }
  }
  return result;
}
