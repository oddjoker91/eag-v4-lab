# Subscription topics

Session 2 extends the [Session 1 Chrome extension](../assignment-1/README.md) with topic labels on the filtered YouTube Home. **Group by topic** generates up to three suggested labels plus **All**. Selecting a topic places its videos above the channel rows.

## Run locally

1. In this folder, create a local `.env` file with `GEMINI_API_KEY=your-key`. The default model is `gemini-3.6-flash`. Set `GEMINI_MODEL` to use a different Gemini model that supports streamed structured output.
2. Start the loopback server from this folder with `node --env-file=.env server.mjs` using Node.js 22 or newer.
3. Disable the Session 1 copy if installed. In `chrome://extensions`, enable Developer mode and load this folder's `extension` directory unpacked.
4. Sign in to YouTube, open Home, and opt in to **Filter YouTube Home** from the extension menu. Click **Group by topic** above the feed.

The request sends at most 24 video titles with temporary numeric IDs. The loopback server keeps the provider key out of the extension and forwards the streamed reply. Draft labels appear as they arrive. After validation, the extension maps the temporary IDs back to the video cards locally. An invalid reply triggers one retry that includes the validation error.

Run `node --test assignment-2/server.test.mjs` from the repository root to exercise the stream and retry using a test provider.
