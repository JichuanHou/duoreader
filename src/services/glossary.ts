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

/**
 * Only terms the reader has actually ruled on. A proposal steering a
 * translation is useful — holding the scan's own guess across a chapter is
 * what keeps that chapter internally consistent — but it must not be the
 * reason a block is declared wrong and sent back to the model. The scan can
 * be wrong, and the lookup behind it can be wrong about which Rollo the book
 * means; spending a request to force a guess nobody agreed to onto text that
 * may well be right is the one thing a guess should not be allowed to do.
 */
export function ruledGlossaryEntries(entries: GlossaryEntry[]): GlossaryEntry[] {
  return entries.filter((entry) => termStatus(entry) === "confirmed" && entry.targetTerm.trim());
}

function words(value: string): string[] {
  return value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Longest character run treated as a shareable part of a name. */
const MAX_SHARED_RUN = 4;

/**
 * The parts of a term another entry could turn out to share. A term written
 * with spaces offers its words: "Breuer" out of "Josef Breuer" is what makes
 * the two entries comparable at all.
 *
 * A term in a script that does not space its words offers nothing that way.
 * 月之木先輩 is a single indivisible word, so it shared nothing with 月之木,
 * and every check built on shared words was inert for Japanese and Chinese —
 * which is most of what this application is pointed at. Those terms offer
 * their character runs instead, which is where a shared surname actually
 * lives. Two characters is the shortest run that means anything and four the
 * longest a surname usually needs.
 */
function sharedUnits(value: string): string[] {
  const units: string[] = [];
  for (const word of words(value)) {
    if (!UNSPACED_SCRIPT.test(word)) {
      if (word.length >= 2) {
        units.push(word);
      }
      continue;
    }
    for (let length = 2; length <= Math.min(MAX_SHARED_RUN, word.length); length += 1) {
      for (let index = 0; index + length <= word.length; index += 1) {
        units.push(word.slice(index, index + length));
      }
    }
  }
  return units;
}

/**
 * The parts of a term that can stand for who it is, as opposed to merely
 * appearing in it. Japanese and Chinese put the family name first, so a shared
 * identity shows up at the front, while a shared ending is an honorific and
 * means the opposite: 小鞠ちゃん and 華恋ちゃん are two different people, and so
 * are 月之木先輩 and 玉木先輩. Grouping on every run alike put those pairs
 * together and then reported each as one name spelled two ways.
 *
 * Only for scripts without spaces. "Breuer" is the second word of both
 * "Josef Breuer" and "Frau Breuer" and is exactly what should group them, so a
 * spaced term still offers all of its words.
 *
 * A given name still meets a full name through its own alias entry — 知花
 * opens with 知花 — which is why aliases are asked separately.
 */
function identityUnits(value: string): string[] {
  const units: string[] = [];
  for (const word of words(value)) {
    if (!UNSPACED_SCRIPT.test(word)) {
      if (word.length >= 2) {
        units.push(word);
      }
      continue;
    }
    for (let length = 2; length <= Math.min(MAX_SHARED_RUN, word.length); length += 1) {
      units.push(word.slice(0, length));
    }
  }
  return units;
}

/**
 * The shortest run worth comparing. A Han or kana character carries as much of
 * a name as several Latin letters do — 尼采 is a whole name in two — so a floor
 * written for Latin quietly excluded every two-character Chinese rendering,
 * which is the commonest form there is.
 */
function minRunLength(run: string, spacedMinimum: number): number {
  return UNSPACED_SCRIPT.test(run) ? 2 : spacedMinimum;
}

/**
 * Keeps the other forms a name actually takes — "Breuer" for "Josef Breuer",
 * "Professor Nietzsche" for "Friedrich Nietzsche" — and drops derivations that
 * are not the name at all, like "Viennese" for "Vienna". Sharing a whole word
 * separates the two.
 */
export function usableAliases(entry: GlossaryEntry): string[] {
  const own = new Set(sharedUnits(entry.sourceTerm));
  return (entry.aliases ?? [])
    .map((alias) => alias.trim())
    .filter(
      (alias) =>
        alias &&
        alias.toLowerCase() !== entry.sourceTerm.toLowerCase() &&
        sharedUnits(alias).some((unit) => own.has(unit)),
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
 * wording, and records which blocks to redo so the reader can fix them in
 * place. Agreed is meant strictly: an unreviewed proposal is not grounds for
 * a retranslation.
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
  for (const entry of ruledGlossaryEntries(entries)) {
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
      const matchedAlias = byName
        ? undefined
        : aliases.find((alias) => containsSourceTerm(block.sourceText, alias));
      if (!byName && !matchedAlias) {
        continue;
      }
      const translation = segmentsByBlockId[block.blockId];
      if (!translation?.translatedText) {
        continue;
      }

      // A passage saying only "Breuer" should not be required to spell out
      // 约瑟夫·布罗伊尔; any part of the agreed rendering settles it.
      const satisfied = matchedAlias
        ? satisfiesAgreedRendering(translation.translatedText, entry, matchedAlias)
        : translation.translatedText.includes(entry.targetTerm);
      if (satisfied) {
        matchedCount += 1;
        continue;
      }

      blockIds.push(block.blockId);
      if (!example) {
        example = translation.translatedText.slice(0, 140);
      }

      // A block naming a shorter form was only ever going to write that much
      // of the name, so look for something that size.
      const variantSize = matchedAlias
        ? minimumSharedRendering(entry, matchedAlias)
        : entry.targetTerm.length;
      for (const term of findRenderingVariants(entry.targetTerm, translation.translatedText, variantSize)) {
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

/**
 * Whether a block naming a shorter form of a term rendered it as agreed.
 *
 * A rendering that marks its own components settles this with any one of them:
 * 布罗伊尔 out of 约瑟夫·布罗伊尔 is the whole point of the relaxation. But
 * 八奈见杏菜 marks nothing, so splitting it returns the whole name back, and
 * the relaxation quietly became a demand for all five characters — a block
 * naming only 八奈見 was reported as ignoring the agreed wording however
 * correctly it had been translated, and the reader was offered a retranslation
 * that could only make it worse. Enough of the rendering, shared contiguously,
 * stands in for the components nothing marks.
 */
function satisfiesAgreedRendering(
  translatedText: string,
  entry: GlossaryEntry,
  matchedForm: string,
): boolean {
  const parts = scriptRuns(entry.targetTerm, 2);
  if (parts.length > 1) {
    return parts.some((part) => translatedText.includes(part));
  }
  return (
    longestCommonRun(translatedText, entry.targetTerm) >= minimumSharedRendering(entry, matchedForm)
  );
}

/**
 * How much of the agreed rendering has to be there, given the form the block
 * actually used.
 *
 * Not the whole name: a page saying 古都 can only put two characters of
 * 月之木古都 on the page. Nor the whole of the form used: 月之木先輩 is five
 * characters but names 月之木古都 only by its first three, and 先輩 is
 * translated as the honorific it is, so demanding five called 月之木学姐 a
 * mistranslation of a name it renders perfectly. What the two forms share is
 * exactly the part that must survive into the target — and Han characters
 * carry across about one for one, where kana do not.
 */
function minimumSharedRendering(entry: GlossaryEntry, matchedForm: string): number {
  const shared = longestCommonSubstring(matchedForm, entry.sourceTerm) || matchedForm;
  const han = Array.from(shared).filter((character) => HAN_CHARACTER.test(character)).length;
  return Math.min(Math.max(MIN_SHARED_RENDERING, han), entry.targetTerm.length);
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
    // A part only matters if it can stand for the entry on its own.
    const candidates = new Set([
      ...identityUnits(entry.sourceTerm),
      ...usableAliases(entry).flatMap(identityUnits),
    ]);
    for (const word of candidates) {
      byWord.set(word, [...(byWord.get(word) ?? []), entry]);
    }
  }

  const found: TermContradiction[] = [];
  for (const [word, group] of byWord) {
    if (group.length < 2) {
      continue;
    }
    const disagreeing = group.filter((entry) =>
      group.some((other) => other !== entry && entriesDisagree(entry, other)),
    );
    if (disagreeing.length > 1) {
      found.push({ word, entries: disagreeing });
    }
  }

  return dedupeContradictions(found).sort((left, right) => left.word.localeCompare(right.word));
}

/**
 * One finding per set of entries. A term without spaces offers every character
 * run it contains as a way of being grouped, so 月之木先輩 meets 月之木古都
 * under 月之, 之木 and 月之木 alike — the same disagreement three times over.
 * The longest shared part is kept, being the one that names what they share.
 */
function dedupeContradictions(found: TermContradiction[]): TermContradiction[] {
  const best = new Map<string, TermContradiction>();
  for (const finding of found) {
    const key = finding.entries
      .map((entry) => entry.id)
      .sort()
      .join("\u0000");
    const held = best.get(key);
    if (!held || finding.word.length > held.word.length) {
      best.set(key, finding);
    }
  }
  return Array.from(best.values());
}

/**
 * Whether two entries grouped by a shared part of their source terms disagree
 * about how to write it.
 *
 * Where a rendering separates its components — 约瑟夫·布罗伊尔 — near equality
 * answers it: one spelling is a slip of the other. Nothing separates the
 * components of 月之木学姐, so comparing it against 月乃木古都 end to end finds
 * three characters in five different and calls them unrelated words, when the
 * disagreement is the surname and the surname alone. Asked the other way round
 * it is plain: two entries sharing 月之木 in the source should share its
 * rendering in the target, and these two share only 木.
 *
 * The inversion costs the occasional false positive — two terms that share a
 * run by coincidence and translate it differently on purpose — which is a
 * glance at a row the reader can wave through, against a check that fired for
 * nothing written in Japanese or Chinese at all.
 */
function entriesDisagree(entry: GlossaryEntry, other: GlossaryEntry): boolean {
  if (!UNSPACED_SCRIPT.test(entry.sourceTerm) && !UNSPACED_SCRIPT.test(other.sourceTerm)) {
    return areNearVariants(entry.targetTerm, other.targetTerm);
  }

  // Measured against what the two source terms themselves share, not against
  // the key they were grouped under. That key can arrive through an alias and
  // be longer than anything the two terms have in common: 温水君 and 温水和彦
  // met under 温水君 and were then asked to agree on three characters where
  // the names share two, so a title translated as 同学 beside a bare name
  // looked like a misspelling of it.
  const shared = longestCommonSubstring(entry.sourceTerm, other.sourceTerm);

  // Nothing shared, nothing to spell two ways. Entries reaching each other
  // only through an alias — 慎太郎 and 玉木部長 — are two ways of addressing
  // one person, which is what having separate entries is for.
  if (shared.length < MIN_SHARED_RENDERING) {
    return false;
  }

  return (
    longestCommonRun(entry.targetTerm, other.targetTerm) <
    requiredSharedRendering(shared, entry.targetTerm, other.targetTerm)
  );
}

/** Shortest rendering two entries can share and still be said to agree. */
const MIN_SHARED_RENDERING = 2;
const HAN_CHARACTER = /\p{Script=Han}/u;

/**
 * How much of a rendering two entries must have in common before they count as
 * agreeing about the part they share.
 *
 * It scales with that part rather than sitting at two characters, because two
 * is enough for 八奈见杏菜 and 八奈美 to look settled when 見 is written 见 in
 * one and 美 in the other. Han characters carry across roughly one for one, so
 * a shared 八奈見 asks for three. Kana do not — りん becomes the single
 * character 铃 — so they add nothing to the requirement, and it is capped by
 * the shorter of the two renderings so a short one is never asked for more
 * than it could ever hold.
 */
function requiredSharedRendering(shared: string, left: string, right: string): number {
  const han = Array.from(shared).filter((character) => HAN_CHARACTER.test(character)).length;
  return Math.min(Math.max(MIN_SHARED_RENDERING, han), Math.min(left.length, right.length));
}

function longestCommonSubstring(left: string, right: string): string {
  let best = "";
  let previous = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    const current = new Array<number>(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j += 1) {
      if (left[i - 1] === right[j - 1]) {
        current[j] = previous[j - 1] + 1;
        if (current[j] > best.length) {
          best = left.slice(i - current[j], i);
        }
      }
    }
    previous = current;
  }
  return best;
}

function longestCommonRun(left: string, right: string): number {
  let best = 0;
  let previous = new Array<number>(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i += 1) {
    const current = new Array<number>(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j += 1) {
      if (left[i - 1] === right[j - 1]) {
        current[j] = previous[j - 1] + 1;
        best = Math.max(best, current[j]);
      }
    }
    previous = current;
  }
  return best;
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
      if (length < Math.max(minRunLength(a, 3), minRunLength(b, 3))) {
        continue;
      }
      const distance = editDistance(a.slice(0, length), b.slice(0, length));
      // The floor only ever bites a two-character run, which Latin never
      // produces: without it 部长 beside 部長 would have to differ by nothing
      // at all to count as the same rendering.
      if (distance > 0 && distance <= Math.max(1, Math.floor(length / 3))) {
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
  return value
    .split(/[^\p{L}\p{N}]+/u)
    .filter((run) => run.length >= minRunLength(run, minLength));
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
export function findRenderingVariants(
  expected: string,
  text: string,
  /** Length of the run to look for, when the rendering has no parts to split into. */
  partSize = expected.length,
): string[] {
  const found = new Set<string>();

  // The whole term as well as its parts: 露·莎乐美 differs from 路·莎乐美 only in
  // a one-character run, which is too short to search for on its own.
  const parts = scriptRuns(expected, 2);
  const units = new Set<string>([expected, ...parts]);

  // A rendering with nothing to split on offers only its whole self, so a
  // block naming a shorter form of the name has no window its own size to be
  // found in — which is why such a conflict could be reported but never say
  // what had been written instead.
  if (parts.length <= 1) {
    const size = Math.max(MIN_SHARED_RENDERING, Math.min(partSize, expected.length));
    for (let index = 0; index + size <= expected.length; index += 1) {
      units.add(expected.slice(index, index + size));
    }
  }

  for (const run of units) {
    if (run.length < 2) {
      continue;
    }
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
