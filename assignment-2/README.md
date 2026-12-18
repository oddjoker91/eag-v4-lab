# Subscription topics

Session 2 adds **Search subscriptions** to the filtered YouTube Home. Enter a topic and press Enter or click the search icon. Matching videos appear above the channel rows as the model sends their IDs. Select **Helpful** or **Not relevant** on a validated result. Feedback is stored in Chrome for the current YouTube account, search term, and video. It is not sent to the model and does not change ranking.

## Install and use

1. Disable the Session 1 copy if installed. In `chrome://extensions`, enable Developer mode and load this folder's `extension` directory unpacked. If you already loaded assignment 2, reload the extension and refresh YouTube.
2. Open the extension popup. Under **AI search**, choose OpenAI, Gemini, or Claude, paste that provider's API key, and select **Save and use**. The selected provider remains active until you switch. Keys are saved separately in the extension's local browser data. To switch to a provider with a saved key, select it and click **Save and use**. Use **Remove key** to clear the selected provider's saved key.
3. Sign in to YouTube, open Home, and turn on **Filter YouTube Home** in the popup. Enter a term in **Search subscriptions** above the feed.

The extension calls the selected API directly. Default models are GPT-5.4 mini, Gemini 3.5 Flash-Lite, and Claude Haiku 5.5. A new search sends your query and the loaded feed’s titles, durations, channel names, and any available description snippets with temporary numeric IDs. The model ranks videos by meaning and considers synonyms, acronyms, and natural-language requests such as “a short beginner guide to deploying apps to Kubernetes.” Cards appear as their IDs arrive, with watch links and feedback enabled after the full reply passes validation. An invalid reply clears the preview and triggers one retry with the validation error. The same search term for the same YouTube account reuses the saved video list and order, even if the feed or provider changes. Use **Refresh results** to run a new search against your current feed.

## Developer checks

Run `node --test assignment-2/*.test.mjs` from the repository root. These tests exercise the shared validation and retry logic, the provider stream adapters, and the original development relay with mock responses. The relay is separate from the extension and can be started with `node --env-file=.env server.mjs` in this directory if needed for development.
