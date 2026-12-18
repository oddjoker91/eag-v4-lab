import { schema } from "./topic-engine.mjs";

export const providers = {
  openai: { label: "OpenAI", model: "gpt-5.4-mini" },
  gemini: { label: "Gemini", model: "gemini-3.6-flash" },
  claude: { label: "Claude", model: "claude-haiku-5-5" },
};

function providerRequest(provider, key, prompt, model) {
  const headers = { "Content-Type": "application/json" };
  switch (provider) {
    case "openai":
      return {
        url: "https://api.openai.com/v1/responses",
        headers: { ...headers, Authorization: "Bearer " + key },
        body: {
          model, input: prompt, stream: true, store: false,
          text: { format: { type: "json_schema", name: "subscription_topics", strict: true, schema } },
        },
      };
    case "gemini":
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models/" +
          encodeURIComponent(model) + ":streamGenerateContent?alt=sse",
        headers: { ...headers, "x-goog-api-key": key },
        body: {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema },
        },
      };
    case "claude":
      return {
        url: "https://api.anthropic.com/v1/messages",
        headers: { ...headers, "x-api-key": key, "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true" },
        body: {
          model, max_tokens: 1024, stream: true, messages: [{ role: "user", content: prompt }],
          output_config: { format: { type: "json_schema", schema } },
        },
      };
  }
}

async function* events(body) {
  let pending = "";
  let data = [];
  const decoder = new TextDecoderStream();
  for await (const chunk of body.pipeThrough(decoder)) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      if (line.trim() || !data.length) continue;
      const payload = data.join("\n");
      data = [];
      if (payload !== "[DONE]") yield JSON.parse(payload);
    }
  }
  if (pending.startsWith("data:")) data.push(pending.slice(5).trimStart());
  if (data.length && data[0] !== "[DONE]") yield JSON.parse(data.join("\n"));
}

export async function* streamTopics(provider, key, prompt, signal, model = providers[provider].model) {
  const { url, headers, body } = providerRequest(provider, key, prompt, model);
  const label = providers[provider].label;
  const response = await fetch(url, {
    method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error",
  });
  if (!response.ok || !response.body) {
    const action = response.status === 401 || response.status === 403 ? "Check your API key and model access."
      : response.status === 429 ? "Check your API quota or billing, then try again."
      : "Check your account and try again.";
    throw new Error(label + " returned HTTP " + response.status + ". " + action);
  }

  for await (const event of events(response.body)) {
    if (event.error || event.type === "error" || event.type === "response.failed") {
      throw new Error(label + " couldn’t finish the request. Try again.");
    }
    if (provider === "openai" && event.type === "response.output_text.delta") yield event.delta;
    if (provider === "claude" && event.delta?.type === "text_delta") yield event.delta.text;
    if (provider === "gemini") {
      for (const part of event.candidates?.[0]?.content?.parts ?? []) {
        if (part.text && !part.thought) yield part.text;
      }
    }
  }
}
