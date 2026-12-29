// Request formats and models carried over from Web Notes.
import { instructions, schema } from "../extension/posts.js";

export const providers = {
  gemini: { label: "Gemini", recipient: "Google", origin: "https://generativelanguage.googleapis.com", model: "gemini-3.5-flash-lite", limit: 24000 },
  openai: { label: "OpenAI", recipient: "OpenAI", origin: "https://api.openai.com", model: "gpt-5.4-mini", limit: 24000 },
  claude: { label: "Claude", recipient: "Anthropic", origin: "https://api.anthropic.com", model: "claude-haiku-5-5", limit: 24000 },
};

export async function ask({ provider, keys }, text) {
  const { label, origin, model } = providers[provider];
  const key = keys[provider];
  const headers = { "Content-Type": "application/json" };
  let url, body;
  if (provider === "openai") {
    url = origin + "/v1/responses";
    headers.Authorization = "Bearer " + key;
    body = { model, instructions, input: text, store: false, max_output_tokens: 3000,
      text: { format: { type: "json_schema", name: "briefing", schema, strict: true } } };
  } else if (provider === "gemini") {
    url = `${origin}/v1beta/models/${model}:generateContent`;
    headers["x-goog-api-key"] = key;
    body = { systemInstruction: { parts: [{ text: instructions }] }, contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: { maxOutputTokens: 3000, responseMimeType: "application/json", responseJsonSchema: schema } };
  } else {
    url = origin + "/v1/messages";
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    body = { model, system: instructions, messages: [{ role: "user", content: text }], max_tokens: 3000,
      output_config: { format: { type: "json_schema", schema } } };
  }
  let response;
  try {
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new Error(error.name === "TimeoutError" ? `${label} took too long.` : `Couldn’t reach ${label}.`);
  }
  if (response.status === 401 || response.status === 403) throw new Error(`${label} rejected the API key.`);
  if (response.status === 429) throw new Error(`${label} reached its quota or rate limit. Try again later.`);
  if (!response.ok) throw new Error(`${label} couldn’t write the key points (HTTP ${response.status}).`);
  const result = await response.json();
  if (provider === "openai") {
    return (result.output ?? []).flatMap(item => item.content ?? []).filter(part => part.type === "output_text").map(part => part.text).join("");
  }
  if (provider === "claude") return (result.content ?? []).filter(part => part.type === "text").map(part => part.text).join("");
  return (result.candidates?.[0]?.content?.parts ?? []).filter(part => !part.thought && part.text).map(part => part.text).join("");
}
