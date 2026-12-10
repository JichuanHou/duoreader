export interface ModelConnection { baseUrl: string; apiKey: string; model: string; }

const NO_TEMPERATURE_MODEL_RE = /^(?:models\/)?gemini-(?:[4-9](?:\b|-|\.)|3\.[6-9](?:\b|-))/i;
export const supportsCustomTemperature = (model: string): boolean => !NO_TEMPERATURE_MODEL_RE.test(model.trim());

type Message = { content?: string | Array<{ type?: string; text?: string }> };
interface ChatResponse { choices?: Array<{ message?: Message; delta?: Message }>; }

export function postChat(baseUrl: string, apiKey: string, body: object, signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal,
  });
}

export function responseText(payload: ChatResponse, field: "message" | "delta" = "message"): string {
  const content = payload.choices?.[0]?.[field]?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((p) => (typeof p.text === "string" ? p.text : "")).join("") : "";
}

export function extractStructuredPayload(rawText: string, errorMessage = "Model returned text that could not be parsed as JSON."): unknown {
  const normalized = rawText.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
  for (const candidate of [normalized, ...collectJsonCandidates(normalized)]) {
    try { return JSON.parse(candidate); } catch {}
  }
  throw new Error(errorMessage);
}

function collectJsonCandidates(value: string): string[] {
  const candidates: string[] = [], stack: string[] = [];
  let start = 0, quoted = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (stack.length) {
      if (quoted && char === "\\") { i++; continue; }
      if (char === '"') { quoted = !quoted; continue; }
      if (quoted) continue;
    }
    if (char === "[" || char === "{") {
      if (!stack.length) { start = i; quoted = false; }
      stack.push(char === "[" ? "]" : "}");
    } else if (stack[stack.length - 1] === char) {
      stack.pop();
      if (!stack.length) candidates.push(value.slice(start, i + 1));
    }
  }
  return candidates.sort((a, b) => b.length - a.length);
}
