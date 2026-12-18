# Subscription topics

Session 2 extends the [Session 1 Chrome extension](../assignment-1/README.md) with topic labels on the filtered YouTube Home. **Group by topic** generates up to three suggested labels plus **All**. Enter a topic in **Search subscriptions** and press Enter or click the search icon. The search term appears as a removable chip and its matching videos appear above the channel rows. Selecting a topic places its videos above the channel rows. A chosen topic leaves room for up to two suggested topics plus **All**.

## Install and use

1. Disable the Session 1 copy if installed. In `chrome://extensions`, enable Developer mode and load this folder's `extension` directory unpacked. If you already loaded assignment 2, reload the extension and refresh YouTube.
2. Open the extension popup. Under **AI topics**, choose OpenAI, Gemini, or Claude, paste that provider's API key, and select **Save and use**. The selected provider remains active until you switch. Keys are saved separately in the extension's local browser data. To switch to a provider with a saved key, select it and click **Save and use**. Use **Remove key** to clear the selected provider's saved key.
3. Sign in to YouTube, open Home, and turn on **Filter YouTube Home** in the popup. Click **Group by topic** above the feed.

The extension calls the selected API directly. Default models are GPT-5.4 mini, Gemini 3.5 Flash-Lite, and Claude Haiku 5.5. Automatic grouping sends up to 24 video titles with temporary numeric IDs. Choosing a topic sends the topic and the loaded feed’s titles. The model ranks related videos by meaning, including titles that use different words. The Model output panel shows the JSON as it streams in. Draft labels appear as they arrive. After validation, the extension maps temporary IDs back to the video cards locally. An invalid reply triggers one retry that includes the validation error. The extension remembers the last 24 distinct validated groupings locally. Repeating the same set of uploads with the same provider and model reuses the saved topics without another API request.

## Developer checks

Run `node --test assignment-2/*.test.mjs` from the repository root. These tests exercise the shared validation and retry logic, the provider stream adapters, and the original development relay with mock responses. The relay is separate from the extension and can be started with `node --env-file=.env server.mjs` in this directory if needed for development.
