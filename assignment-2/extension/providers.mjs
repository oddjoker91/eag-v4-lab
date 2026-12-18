import { schema } from "./topic-engine.mjs";

export const providers = {
  openai: { label: "OpenAI", model: "gpt-5.4-mini" },
  gemini: { label: "Gemini", model: "gemini-3.5-flash-lite" },
  claude: { label: "Claude", model: "claude-haiku-5-5" },
};

function providerRequest(provider, key, prompt, model, outputSchema, { thinkingLevel } = {}) {
  const headers = { "Content-Type": "application/json" };
  switch (provider) {
    case "openai":
      return {
        url: "https://api.openai.com/v1/responses",
        headers: { ...headers, Authorization: "Bearer " + key },
        body: {
          model, input: prompt, stream: true, store: false, max_output_tokens: 768,
          text: { format: { type: "json_schema", name: "subscription_topics", strict: true, schema: outputSchema } },
        },
      };
    case "gemini":
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/models/" +
          encodeURIComponent(model) + ":streamGenerateContent?alt=sse",
        headers: { ...headers, "x-goog-api-key": key },
        body: {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json", responseJsonSchema: outputSchema, maxOutputTokens: 1024,
            ...(thinkingLevel && { thinkingConfig: { thinkingLevel } }),
          },
        },
      };
    case "claude":
      return {
        url: "https://api.anthropic.com/v1/messages",
        headers: { ...headers, "x-api-key": key, "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true" },
        body: {
          model, max_tokens: 1024, stream: true, messages: [{ role: "user", content: prompt }],
          output_config: { format: { type: "json_schema", schema: outputSchema } },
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
      if (payload === "[DONE]") return;
      yield JSON.parse(payload);
    }
  }
  if (pending.startsWith("data:")) data.push(pending.slice(5).trimStart());
  if (data.length && data[0] !== "[DONE]") yield JSON.parse(data.join("\n"));
}

export async function* streamTopics(provider, key, prompt, signal, model = providers[provider].model, outputSchema = schema, observeEvent, options) {
  const { url, headers, body } = providerRequest(provider, key, prompt, model, outputSchema, options);
  const label = providers[provider].label;
  const deadline = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  let stage = "waiting for a connection";
  let timer;
  function watchForStall() {
    clearTimeout(timer);
    // Chrome can terminate an extension worker if response headers take over 30 seconds.
    timer = setTimeout(() => deadline.abort(), 25_000);
  }

  try {
    watchForStall();
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify(body), signal: requestSignal, redirect: "error",
    });
    if (!response.ok || !response.body) {
      const action = response.status === 401 || response.status === 403 ? "Check your API key and model access."
        : response.status === 429 ? "Check your API quota or billing, then try again."
        : "Check your account and try again.";
      throw new Error(label + " returned HTTP " + response.status + ". " + action);
    }

    stage = "waiting for the model to send its reply";
    watchForStall();
    let geminiFinished = false;
    for await (const event of events(response.body)) {
      watchForStall();
      observeEvent?.(event);
      if (event.error || event.type === "error" || event.type === "response.failed") {
        throw new Error(label + " couldn’t finish the request. Try again.");
      }
      if (provider === "openai") {
        if (event.type === "response.output_text.delta") yield event.delta;
        if (event.type === "response.completed" || event.type === "response.incomplete") return;
      }
      if (provider === "claude") {
        if (event.delta?.type === "text_delta") yield event.delta.text;
        if (event.type === "message_stop") return;
      }
      if (provider === "gemini") {
        const candidate = event.candidates?.[0];
        for (const part of candidate?.content?.parts ?? []) {
          if (part.text && !part.thought) yield part.text;
        }
        if (candidate?.finishReason) geminiFinished = true;
        if (geminiFinished && (!observeEvent || event.usageMetadata)) return;
      }
    }
  } catch (error) {
    if (deadline.signal.aborted) {
      throw new Error(label + " timed out while " + stage + ". Try again or switch providers in the extension popup.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
