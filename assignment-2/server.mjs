import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

import { groupTopics, validVideos } from "./extension/topic-engine.mjs";
import { streamTopics } from "./extension/providers.mjs";

export { groupTopics, validateReply } from "./extension/topic-engine.mjs";

async function* gemini(prompt, signal) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("Set GEMINI_API_KEY in the local topic server.");
  yield* streamTopics("gemini", key, prompt, signal, process.env.GEMINI_MODEL);
}

export function createTopicServer(generate = gemini) {
  return createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/topics" ||
        request.headers["x-subscription-topics"] !== "1") {
      response.writeHead(404).end();
      return;
    }

    let body = "";
    let videos;
    try {
      request.setEncoding("utf8");
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 64 * 1024) {
          response.writeHead(413).end();
          return;
        }
      }
      videos = JSON.parse(body);
      if (!validVideos(videos)) throw new Error("Invalid request");
    } catch {
      response.writeHead(400).end();
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45_000);
    response.on("close", () => controller.abort());
    response.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.flushHeaders();
    const send = event => {
      if (!response.destroyed) response.write(JSON.stringify(event) + "\n");
    };
    try {
      await groupTopics(videos, prompt => generate(prompt, controller.signal), send);
    } catch (error) {
      const message = controller.signal.aborted ? "The topic request timed out." : error.message;
      send({ type: "error", message });
    } finally {
      clearTimeout(timeout);
      response.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createTopicServer().listen(7842, "127.0.0.1", () => {
    console.log("Subscription topics server listening on http://127.0.0.1:7842");
  });
}
