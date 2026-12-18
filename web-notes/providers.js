export const providers = new Map([
  ["openai", { label: "OpenAI", recipient: "OpenAI", origin: "https://api.openai.com", model: "gpt-5.4-mini" }],
  ["gemini", { label: "Gemini", recipient: "Google", origin: "https://generativelanguage.googleapis.com", model: "gemini-3.5-flash-lite" }],
  ["claude", { label: "Claude", recipient: "Anthropic", origin: "https://api.anthropic.com", model: "claude-haiku-5-5" }],
  ["local", { label: "Chrome on-device" }]
]);

const imageType = "image/jpeg";
export const summarySchema = {
  type: "object",
  properties: { bullets: { type: "array", items: { type: "string" } } },
  required: ["bullets"],
  additionalProperties: false
};

export async function promptProvider(provider, key, instructions, text, image, signal, preview) {
  const { label, origin, model } = providers.get(provider);
  const imageData = image ? await encodeScreenshot(image) : undefined;
  signal.throwIfAborted();
  const headers = { "Content-Type": "application/json" };
  let url;
  let body;

  switch (provider) {
    case "openai": {
      url = `${origin}/v1/responses`;
      headers.Authorization = `Bearer ${key}`;
      const content = [{ type: "input_text", text }];
      if (imageData) content.push({ type: "input_image", image_url: `data:${imageType};base64,${imageData}`, detail: "auto" });
      body = {
        model, instructions, input: [{ role: "user", content }], store: false, stream: true, max_output_tokens: 1536,
        text: { format: { type: "json_schema", name: "research_summary", schema: summarySchema, strict: true } }
      };
      break;
    }
    case "gemini": {
      url = `${origin}/v1beta/models/${model}:streamGenerateContent?alt=sse`;
      headers["x-goog-api-key"] = key;
      const parts = [{ text }];
      if (imageData) parts.push({ inlineData: { mimeType: imageType, data: imageData } });
      body = {
        systemInstruction: { parts: [{ text: instructions }] },
        contents: [{ role: "user", parts }],
        generationConfig: { maxOutputTokens: 1536, responseMimeType: "application/json", responseJsonSchema: summarySchema }
      };
      break;
    }
    case "claude": {
      url = `${origin}/v1/messages`;
      headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
      headers["anthropic-dangerous-direct-browser-access"] = "true";
      const content = [{ type: "text", text }];
      if (imageData) content.push({ type: "image", source: { type: "base64", media_type: imageType, data: imageData } });
      body = {
        model, system: instructions, messages: [{ role: "user", content }], stream: true, max_tokens: 1536,
        output_config: { format: { type: "json_schema", schema: summarySchema } }
      };
      break;
    }
  }

  const response = await fetch(url, {
    method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error"
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error(`${label} rejected the API key or its permissions.`);
    if (response.status === 429) throw new Error(`${label} reached its quota or rate limit. Try again later.`);
    throw new Error(`${label} could not generate a summary (HTTP ${response.status}).`);
  }
  if (response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
    let text = "";
    for await (const event of serverEvents(response.body)) {
      if (event.error || event.type === "error" || event.type === "response.failed") {
        throw new Error(`${label} could not finish the summary.`);
      }
      const delta = provider === "openai" ? event.type === "response.output_text.delta" && event.delta
        : provider === "claude" ? event.delta?.type === "text_delta" && event.delta.text
        : geminiText(event);
      if (!delta) continue;
      text += delta;
      preview(text);
    }
    return text;
  }

  const result = await response.json();
  if (provider === "openai") {
    return (result.output ?? []).filter(item => item.type === "message")
      .flatMap(item => item.content ?? []).filter(part => part.type === "output_text")
      .map(part => part.text).join("\n");
  }
  if (provider === "claude") {
    return (result.content ?? []).filter(part => part.type === "text").map(part => part.text).join("\n");
  }
  return geminiText(result);
}

function geminiText(result) {
  return (result.candidates?.[0]?.content?.parts ?? [])
    .filter(part => !part.thought && part.text).map(part => part.text).join("");
}

export async function promptGeminiBenchmark({ model, key, instructions, text, image, signal, preview, onUsage }) {
  const input = [{ type: "text", text }];
  if (image) input.push({ type: "image", mime_type: imageType, data: await encodeScreenshot(image) });
  const response = await fetch(`${providers.get("gemini").origin}/v1beta/interactions?alt=sse`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Api-Revision": "2026-05-20",
      "x-goog-api-key": key
    },
    body: JSON.stringify({
      model, input, system_instruction: instructions, stream: true, store: false,
      generation_config: { thinking_level: "low", max_output_tokens: 4096 },
      response_format: { type: "text", mime_type: "application/json", schema: summarySchema }
    }),
    signal,
    redirect: "error"
  });
  if (!response.ok) throw new Error(`Gemini returned HTTP ${response.status}.`);
  if (!response.body) throw new Error("Gemini returned no response stream.");
  let output = "";
  let complete = false;
  for await (const event of serverEvents(response.body)) {
    if (event.event_type === "error") throw new Error("Gemini stopped before completing the response.");
    if (event.event_type === "interaction.completed") {
      onUsage(event.interaction?.usage);
      complete = true;
    }
    if (event.event_type === "step.delta" && event.delta?.type === "text") {
      output += event.delta.text ?? "";
      preview(output);
    }
  }
  if (!complete) throw new Error("Gemini closed the stream before reporting completion.");
  return output;
}

async function* serverEvents(stream) {
  let pending = "";
  let data = [];
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith("data:")) data.push(line.slice(5).trimStart().trimEnd());
      if (line.trim() || !data.length) continue;
      const payload = data.join("\n");
      data = [];
      if (payload === "[DONE]") return;
      yield JSON.parse(payload);
    }
  }
  if (pending.startsWith("data:")) data.push(pending.slice(5).trim());
  if (data.length && data[0] !== "[DONE]") yield JSON.parse(data.join("\n"));
}

async function encodeScreenshot(image) {
  const bitmap = await createImageBitmap(image);
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
    const context = canvas.getContext("2d", { alpha: false });
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = await canvas.convertToBlob({ type: imageType, quality: 0.88 });
    return new Uint8Array(await jpeg.arrayBuffer()).toBase64();
  } finally {
    bitmap.close();
  }
}
