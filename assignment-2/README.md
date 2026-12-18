# Subscription topics

Session 2 adds **Search subscriptions** to the filtered YouTube Home. Enter a topic and press Enter or click the search icon. Matching videos appear above the channel rows as the model sends their IDs. Select **Helpful** or **Not helpful** on a validated result. Feedback is stored in Chrome for the current YouTube account, search term, and video. It is not sent to the model and does not change ranking.

## Install and use

1. Disable the Session 1 copy if installed. In `chrome://extensions`, enable Developer mode and load this folder's `extension` directory unpacked. If you already loaded assignment 2, reload the extension and refresh YouTube.
2. Open the extension popup. Under **AI search**, choose OpenAI, Gemini, or Claude, paste that provider's API key, and select **Save and use**. The selected provider remains active until you switch. Keys are saved separately in the extension's local browser data. To switch to a provider with a saved key, select it and click **Save and use**. Use **Remove key** to clear the selected provider's saved key.
3. Sign in to YouTube, open Home, and turn on **Filter YouTube Home** in the popup. Enter a term in **Search subscriptions** above the feed.

The extension calls the selected API directly. Default models are GPT-5.4 mini, Gemini 3.5 Flash-Lite, and Claude Haiku 5.5. A new search sends your query and the loaded feed’s titles, durations, channel names, and any available description snippets with temporary numeric IDs. The model ranks videos by meaning and considers synonyms, acronyms, and natural-language requests such as “a short beginner guide to deploying apps to Kubernetes.” Cards appear as their IDs arrive, with watch links and feedback enabled after the full reply passes validation. An invalid reply clears the preview and triggers one retry with the validation error. Expand **Model JSON** below the search box to watch the provider’s actual reply stream in. New saved searches also retain the JSON. The same search term for the same YouTube account reuses the saved video list and order, even if the feed or provider changes. Use **Refresh results** to run a new search against your current feed.

## Two-model baseline

Open **Run model benchmark** from the extension popup after saving your Gemini API key. It compares Gemini 4 Hydrogen and Gemini 3.6 Flash using the same key and low thinking on both models. Both models are listed on the Gemini API free tier, subject to the project’s quotas. The runner uses the same search prompt, structured output, streaming parser, and validation retry as the extension. It sends the same five search terms to each model separately against a synthetic feed, bypassing saved search results. The report shows both validated JSON replies side by side, with the expected video IDs. For a terminal run, use `node --env-file=.env benchmark.mjs` from this directory with `GEMINI_API_KEY` in your local `.env` file. Pass `gemini gemini-flash` to compare Flash-Lite and Flash instead.

The report shows exact-set task success after any retry, the first-pass syntactically valid JSON rate over all five tasks, and median latency from request start to first card and to final result. Tasks without streamed matches are excluded from first-card latency. Estimated cost includes retries at standard text list prices per million tokens. Free tiers, caching discounts, and account-specific rates can affect actual billing. [Gemini Flash-Lite pricing](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite#pricing) · [Gemini Hydrogen pricing](https://aistudio.google.com/docs/models/gemini-4-hydrogen#pricing) · [Gemini Flash pricing](https://aistudio.google.com/docs/models/gemini-3.6-flash#pricing) · [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing) · [OpenAI pricing](https://developers.openai.com/api/docs/models/gpt-5.4-mini)

### Live results

#### Run 1

| Model | Task success | First-pass valid JSON | Median first card | Median total latency | Estimated total cost |
| --- | --- | --- | --- | --- | --- |
| gemini-4-hydrogen | 0/5 | 0/5 | n/a | 26000 ms | Unavailable (missing usage) |
| gemini-3.6-flash | 3/5 | 3/5 | 29488 ms | 26000 ms | Unavailable (missing usage) |

Hydrogen had five request failures. Flash returned the expected IDs for three searches and had two request failures. The benchmark reported those failures as provider errors or timeouts. First-card latency only counts searches that streamed a card, while total latency includes failed requests. Neither model reported enough token usage to estimate the total cost.

##### Run 1 replies

| Search term | Expected IDs | gemini-4-hydrogen | gemini-3.6-flash |
| --- | --- | --- | --- |
| room echo recording | `[3]` | Provider request failed or timed out. | Provider request failed or timed out. |
| beginner Kubernetes deployment under 10 minutes | `[1]` | Provider request failed or timed out. | Provider request failed or timed out. |
| extra monitor and accessory ports | `[5]` | Provider request failed or timed out. | `{"videoIds":[5]}` · pass |
| Kubernetes | `[1,2]` | Provider request failed or timed out. | `{"videoIds":[1,2]}` · pass |
| sourdough | `[]` | Provider request failed or timed out. | `{"videoIds":[]}` · pass |

#### Run 2

| Model | Task success | First-pass valid JSON | Median first card | Median total latency | Estimated total cost |
| --- | --- | --- | --- | --- | --- |
| gemini-4-hydrogen | 0/5 | 0/5 | n/a | 5234 ms | Unavailable (missing usage) |
| gemini-3.6-flash | 0/5 | 0/5 | n/a | 25999 ms | Unavailable (missing usage) |

Neither model returned a usable reply in this run. Hydrogen reported HTTP 503 for three searches. The other seven requests were reported as failures or timeouts.

##### Run 2 replies

| Search term | Expected IDs | gemini-4-hydrogen | gemini-3.6-flash |
| --- | --- | --- | --- |
| room echo recording | `[3]` | Provider HTTP 503 | Provider request failed or timed out. |
| beginner Kubernetes deployment under 10 minutes | `[1]` | Provider HTTP 503 | Provider request failed or timed out. |
| extra monitor and accessory ports | `[5]` | Provider HTTP 503 | Provider request failed or timed out. |
| Kubernetes | `[1,2]` | Provider request failed or timed out. | Provider request failed or timed out. |
| sourdough | `[]` | Provider request failed or timed out. | Provider request failed or timed out. |

#### Run 3

| Model | Task success | First-pass valid JSON | Median first card | Median total latency | Estimated total cost |
| --- | --- | --- | --- | --- | --- |
| gemini-4-hydrogen | 0/5 | 0/5 | n/a | 3176 ms | Unavailable (missing usage) |
| gemini-3.6-flash | 0/5 | 0/5 | n/a | 119 ms | Unavailable (missing usage) |

Neither model returned a usable reply. Hydrogen reported three HTTP 503 errors, and Flash reported three HTTP 429 errors. The remaining four requests were reported as failures or timeouts. Flash’s 119 ms median measures time to failure.

##### Run 3 replies

| Search term | Expected IDs | gemini-4-hydrogen | gemini-3.6-flash |
| --- | --- | --- | --- |
| room echo recording | `[3]` | Provider HTTP 503 | Provider request failed or timed out. |
| beginner Kubernetes deployment under 10 minutes | `[1]` | Provider HTTP 503 | Provider request failed or timed out. |
| extra monitor and accessory ports | `[5]` | Provider HTTP 503 | Provider HTTP 429 |
| Kubernetes | `[1,2]` | Provider request failed or timed out. | Provider HTTP 429 |
| sourdough | `[]` | Provider request failed or timed out. | Provider HTTP 429 |

#### Run 4

| Model | Task success | First-pass valid JSON | Median first card | Median total latency | Estimated total cost |
| --- | --- | --- | --- | --- | --- |
| gemini-4-hydrogen | 0/5 | 0/5 | n/a | 1 ms | Unavailable (missing usage) |
| gemini-3.6-flash | 0/5 | 0/5 | n/a | 115 ms | Unavailable (missing usage) |

Neither model returned valid JSON. Hydrogen reported one HTTP 503 error, and Flash reported four HTTP 429 errors. The other five requests were reported as failures or timeouts. Both latency medians measure time to failure.

##### Run 4 replies

| Search term | Expected IDs | gemini-4-hydrogen | gemini-3.6-flash |
| --- | --- | --- | --- |
| room echo recording | `[3]` | Provider HTTP 503 | Provider request failed or timed out. |
| beginner Kubernetes deployment under 10 minutes | `[1]` | Provider request failed or timed out. | Provider HTTP 429 |
| extra monitor and accessory ports | `[5]` | Provider request failed or timed out. | Provider HTTP 429 |
| Kubernetes | `[1,2]` | Provider request failed or timed out. | Provider HTTP 429 |
| sourdough | `[]` | Provider request failed or timed out. | Provider HTTP 429 |

Video IDs refer to the fixed sample feed.

- 1 — Deploy an app with Helm
- 2 — Scaling Kubernetes workloads
- 3 — Give your microphone a quieter room
- 4 — A practical guide to bass fishing
- 5 — Set up a USB-C dock
- 6 — Make a budget spreadsheet

## Developer checks

Run `node --test assignment-2/*.test.mjs` from the repository root. These tests exercise the shared validation and retry logic, the provider stream adapters, and the original development relay with mock responses. The relay is separate from the extension and can be started with `node --env-file=.env server.mjs` in this directory if needed for development.
