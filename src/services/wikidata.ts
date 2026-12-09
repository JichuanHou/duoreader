const ENDPOINT = "https://www.wikidata.org/w/api.php";
const MAX_CONCURRENT = 4;

interface WikidataTermMatch { sourceTerm: string; targetTerm: string; qid: string; description?: string; }

const LANGUAGE_CODES: Array<[RegExp, string]> = [
  [/simplified|简体|zh[-_]?hans|zh[-_]?cn/i, "zh-hans"],
  [/traditional|繁體|繁体|zh[-_]?hant|zh[-_]?tw|zh[-_]?hk/i, "zh-hant"],
  [/chinese|中文|汉语/i, "zh-hans"], [/japanese|日本語|日语/i, "ja"], [/korean|한국어|韩语/i, "ko"],
  [/french|français|法语/i, "fr"], [/german|deutsch|德语/i, "de"], [/spanish|español|西班牙语/i, "es"],
  [/portuguese|português/i, "pt"], [/italian|italiano/i, "it"], [/russian|русский|俄语/i, "ru"], [/english|英语/i, "en"],
];

function isNameItem(description: string): boolean {
  const value = description.trim().replace(/\s*[（(].*$/, "");
  return /^(?:(?:male|female|unisex|masculine|feminine)\s+)?(?:given name|first name|forename|family name|surname|name)$/i.test(value) ||
    /^(?:(?:男性|女性|男子|女子|中性)?(?:人名|名字|名)|姓氏|地名)$/.test(value);
}

const cache = new Map<string, WikidataTermMatch | null>();

export async function lookupAuthoritativeTerms(input: {
  terms: string[]; targetLanguage: string; signal?: AbortSignal;
}): Promise<Map<string, WikidataTermMatch>> {
  const found = new Map<string, WikidataTermMatch>();
  const lang = input.targetLanguage.trim();
  const uselang = lang ? LANGUAGE_CODES.find(([pattern]) => pattern.test(lang))?.[1] : undefined;
  if (!uselang) return found;

  const queue = Array.from(new Set(input.terms.map((t) => t.trim()).filter(Boolean)));
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, queue.length) }, async () => {
    for (let term = queue.shift(); term; term = queue.shift()) {
      const match = await lookupTerm(term, uselang, input.signal);
      if (match) found.set(term, match);
    }
  }));
  return found;
}

async function lookupTerm(term: string, uselang: string, signal?: AbortSignal): Promise<WikidataTermMatch | undefined> {
  const cacheKey = `${uselang}::${term.toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached ?? undefined;
  const params = new URLSearchParams({
    action: "wbsearchentities", format: "json", language: "en", uselang, limit: "1", origin: "*", search: term,
  });
  try {
    const response = await fetch(`${ENDPOINT}?${params}`, { signal });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as {
      search?: Array<{ id?: string; label?: string; description?: string; match?: { text?: string; type?: string } }>;
    };
    const hit = payload.search?.[0];
    const label = hit?.label?.trim();
    if (!hit?.id || !label || label.toLowerCase() === term.toLowerCase() || hit.match?.type !== "label" ||
      (hit.match.text ?? "").trim().toLowerCase() !== term.toLowerCase() || isNameItem(hit.description ?? "")) {
      cache.set(cacheKey, null);
      return undefined;
    }
    const match: WikidataTermMatch = { sourceTerm: term, targetTerm: label, qid: hit.id, description: hit.description?.trim() || undefined };
    cache.set(cacheKey, match);
    return match;
  } catch { return undefined; }
}
