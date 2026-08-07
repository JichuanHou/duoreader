const ENDPOINT = "https://www.wikidata.org/w/api.php";
const MAX_CONCURRENT = 4;

export interface WikidataTermMatch {
  sourceTerm: string;
  targetTerm: string;
  qid: string;
  description?: string;
}

/**
 * The target language is free text, so map the common spellings and give up
 * rather than guess: a wrong code would return wrong-script names.
 */
const LANGUAGE_CODES: Array<[RegExp, string]> = [
  [/simplified|简体|zh[-_]?hans|zh[-_]?cn/i, "zh-hans"],
  [/traditional|繁體|繁体|zh[-_]?hant|zh[-_]?tw|zh[-_]?hk/i, "zh-hant"],
  [/chinese|中文|汉语/i, "zh-hans"],
  [/japanese|日本語|日语/i, "ja"],
  [/korean|한국어|韩语/i, "ko"],
  [/french|français|法语/i, "fr"],
  [/german|deutsch|德语/i, "de"],
  [/spanish|español|西班牙语/i, "es"],
  [/portuguese|português/i, "pt"],
  [/italian|italiano/i, "it"],
  [/russian|русский|俄语/i, "ru"],
  [/english|英语/i, "en"],
];

export function wikidataLanguageCode(targetLanguage: string): string | undefined {
  const value = targetLanguage.trim();
  if (!value) {
    return undefined;
  }
  return LANGUAGE_CODES.find(([pattern]) => pattern.test(value))?.[1];
}

/**
 * Whether the item is a name in the abstract rather than someone who bears it.
 * "Jean" resolves to the French male given name and yields 让 — wrong sex, and
 * an everyday verb besides; the model reading the actual page does better with
 * a bare first name than a lookup can.
 *
 * Matched whole, not as a substring: a bare 名 would also fire on 著名哲学家.
 */
function isNameItem(description: string): boolean {
  const value = description.trim().replace(/\s*[（(].*$/, "");
  return (
    /^(?:(?:male|female|unisex|masculine|feminine)\s+)?(?:given name|first name|forename|family name|surname|name)$/i.test(
      value,
    ) ||
    /^(?:男性|女性|男子|女子|中性)?(?:人名|名字|名)$/.test(value) ||
    /^(?:姓氏|地名)$/.test(value)
  );
}

/** Negative results are cached too, so a rescan does not re-ask for fiction. */
const cache = new Map<string, WikidataTermMatch | null>();

/**
 * Looks up the established rendering of real people, places and works, so a
 * reader does not have to build those up by hand. Fictional names are expected
 * to miss, and missing quietly is the correct outcome for them.
 */
export async function lookupAuthoritativeTerms(input: {
  terms: string[];
  targetLanguage: string;
  signal?: AbortSignal;
}): Promise<Map<string, WikidataTermMatch>> {
  const found = new Map<string, WikidataTermMatch>();
  const uselang = wikidataLanguageCode(input.targetLanguage);
  if (!uselang) {
    return found;
  }

  const queue = Array.from(new Set(input.terms.map((term) => term.trim()).filter(Boolean)));
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT, queue.length) }, async () => {
    while (queue.length) {
      const term = queue.shift();
      if (!term) {
        return;
      }
      const match = await lookupTerm(term, uselang, input.signal);
      if (match) {
        found.set(term, match);
      }
    }
  });

  await Promise.all(workers);
  return found;
}

async function lookupTerm(
  term: string,
  uselang: string,
  signal?: AbortSignal,
): Promise<WikidataTermMatch | undefined> {
  const cacheKey = `${uselang}::${term.toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) {
    return cached ?? undefined;
  }

  const params = new URLSearchParams({
    action: "wbsearchentities",
    format: "json",
    language: "en",
    uselang,
    limit: "1",
    origin: "*",
    search: term,
  });

  try {
    const response = await fetch(`${ENDPOINT}?${params.toString()}`, { signal });
    if (!response.ok) {
      return undefined;
    }

    const payload = (await response.json()) as {
      search?: Array<{
        id?: string;
        label?: string;
        description?: string;
        match?: { text?: string; type?: string };
      }>;
    };
    const hit = payload.search?.[0];
    const label = hit?.label?.trim();
    if (!hit?.id || !label) {
      cache.set(cacheKey, null);
      return undefined;
    }

    // Search is fuzzy: "Skaa" comes back as the surname "Skaarup".
    if ((hit.match?.text ?? "").trim().toLowerCase() !== term.toLowerCase()) {
      cache.set(cacheKey, null);
      return undefined;
    }

    // An alias hit still returns the entity's canonical name, so "Nietzsche"
    // would come back as 弗里德里希·尼采 and then be demanded everywhere the
    // short form appears — stilted, and a permanent false conflict.
    if (hit.match?.type !== "label") {
      cache.set(cacheKey, null);
      return undefined;
    }

    // An entity with no label in this language echoes the source term back.
    if (label.toLowerCase() === term.toLowerCase()) {
      cache.set(cacheKey, null);
      return undefined;
    }

    // The item is the name itself, not a bearer of it, so its rendering says
    // nothing about the character in this book.
    const description = hit.description?.trim() ?? "";
    if (isNameItem(description)) {
      cache.set(cacheKey, null);
      return undefined;
    }

    const match: WikidataTermMatch = {
      sourceTerm: term,
      targetTerm: label,
      qid: hit.id,
      description: hit.description?.trim() || undefined,
    };
    cache.set(cacheKey, match);
    return match;
  } catch {
    // Enrichment is best effort; a lookup failure must never fail a scan.
    return undefined;
  }
}
