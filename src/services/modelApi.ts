export interface ModelConnection {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function postChat(baseUrl: string, apiKey: string, body: object, signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal,
  });
}

type Content = string | Array<{ type?: string; text?: string }>;
type Message = { content?: Content };

export interface ChatResponse {
  choices?: Array<{ message?: Message; delta?: Message }>;
}

export function responseText(payload: ChatResponse, field: "message" | "delta" = "message"): string {
  const content = payload.choices?.[0]?.[field]?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => typeof part.text === "string" ? part.text : "").join("");
}

export function extractStructuredPayload(
  rawText: string, errorMessage = "Model returned text that could not be parsed as JSON.",
): unknown {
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

  throw new Error(errorMessage);
}

function collectJsonCandidates(value: string): string[] {
  const candidates: string[] = [];
  const stack: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quoted && char === "\\") {
      i++; // The escaped character is part of the string.
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && (char === "[" || char === "{")) {
      if (!stack.length) start = i;
      stack.push(char === "[" ? "]" : "}");
    } else if (!quoted && stack[stack.length - 1] === char) {
      stack.pop();
      if (!stack.length) candidates.push(value.slice(start, i + 1));
    }
  }
  return candidates.sort((left, right) => right.length - left.length);
}
