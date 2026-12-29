# Assignment 3 · Digest Board

**All Your News. One Place.**

Digest is a personal feed reader for Chrome. Follow YouTube channels, X accounts, Reddit communities, RSS feeds, and websites. Put related sources into groups, refresh when you want an update, and save posts to read later. An optional Telegram bot can search the posts you collected and send a short briefing with original links.

## What makes it an agent

Try **“Count tweets about language models by account across all groups and summarize them.”** A model first turns the request into a search plan. Digest then reads real cached posts, uses a model to classify topics in batches, and counts the matches in code. The drafting call gets the request, the plan, and tool results or selected evidence. Digest sends the answer to Telegram with links pulled from the stored records.

| Tool | Input | What it returns |
| --- | --- | --- |
| `list_digest_groups` | Your connected Digest state | Available group names and IDs, including Ungrouped when applicable |
| `read_group_posts` | Group or account ID, optional platform and date filters | Cached posts with IDs, dates, and original URLs |
| `digest_semantic_search` | A topic and the eligible cached posts | A ranked shortlist plus keyword and meaning-search counts |
| `count_posts_by_source` | Matching posts from the selected sources | Counts of distinct posts by source |

If an account is missing, Digest asks you to check the handle or follow it first. If the request covers too many posts, it asks you to narrow the dates. GitHub Actions collects the posts, while the Telegram bot runs the agent loop and shows the steps in Digest’s Telegram logs.

## How Digest collects posts

```mermaid
flowchart TD
    A["Click Refresh in Chrome"] --> B["GitHub Actions starts the engine"]
    B --> C["Fetch updates and reuse cached posts"]
    C --> D["Save an encrypted edition to GitHub"]
    D --> E["Chrome shows the edition"]
    D --> F["Mac bot imports it into SQLite"]
```

An **edition** is a snapshot of the posts Digest gathered for your selected time window. The default window is seven days. When you click **Refresh**, a small GitHub workflow called the **relay** passes your request to the Python engine in `digest-engine`. The engine reuses posts it already has and fetches updates for the requested sources. Reddit can also supply posts through Chrome’s Browser Collect.

GitHub Actions can build editions on a schedule too. With `X_API_ENABLED=manual`, paid X reads run on manual refreshes. X recent search reaches up to seven days back. A longer window can include older X posts already in the engine cache.

## Where posts and history are saved

**SQLite** is a small database that saves data in files. Digest uses separate files for different jobs.

| Where | What it stores |
| --- | --- |
| **Private `digest-state` GitHub repo** | Encrypted editions, followed sources, groups, settings, and read/saved state. Chrome reads the latest edition from here. |
| **Private engine repo’s `state-db` release** | The engine’s encrypted SQLite cache of posts and how far it has fetched. Each run reloads this cache so it can pick up where the last run left off. |
| **Mac · `edition-history.db`** | Imported editions, post versions, source links, and search embeddings. Keeps previously imported posts after they drop out of the latest edition. |
| **Mac · `telegram-history.db`** | What you asked, the reply the bot produced, and whether delivery was confirmed. Request and reply contents are encrypted. |
| **Mac · `bot.db` (working data)** | Follow-up context, cached AI responses, and AI usage. Separate trace files record the steps and tool results for troubleshooting. |

The bot checks for new editions about every five minutes. It skips copies it has already imported. GitHub’s active edition list keeps about 30 days of dated copies, while the Mac retains the ones it imported. Historical answers can only use the posts it has collected.

The Docker volume keeps local files across restarts. The search database contains readable post text. The bot accepts messages from your configured private Telegram chat. For AI briefings, your chosen provider receives the question and the excerpts it needs.

## How Telegram search works

Try **“Summarize Karpathy’s tweets about language models from the last two days.”** The bot uses **Karpathy** to find a followed account, **tweets** to choose X, and **the last two days** to set the date window. It uses **language models** as the topic. Here’s the path for a topic search.

```mermaid
flowchart TD
    A["Telegram question"] --> B["Identify the account or group, platform, dates and topic"]
    B --> C["SQL filters the local archive"]
    C --> D["BM25<br/>Finds important words in common"]
    C --> E["Embeddings<br/>Find posts with similar meaning"]
    D --> F["Combine the two ranked lists"]
    E --> F
    F --> G["Check relevance and keep the best excerpts"]
    G --> H["Write the reply and attach original links"]
```

1. **Filter with SQL.** The AI turns your question into filters. Digest uses SQL, the language for asking the database for records, to get only the posts in scope. With no date range, the bot normally uses the latest imported edition.
2. **Search by words and by meaning.** **BM25** ranks posts with important query words when you search. An **embedding** is a small list of numbers that represents what a piece of text is about. A model running on the Mac makes and saves these for post titles and excerpts. Meaning search can find “training a text model” even if the post never says “language models.”
3. **Combine, check, and write.** For a topic search, the bot combines the two ranked lists with equal weight by default. This is called **reciprocal rank fusion**. It keeps up to 20 candidates. By default, the AI checks which excerpts look relevant. A separate model call drafts the reply from up to 10 of them. Digest attaches the original links.

When you ask for a **count by source**, the bot checks every eligible cached post in batches and counts unique matches. It asks for a shorter date range if the request covers too many posts.

### Ask the bot and see what it did

- `/digest` covers all followed sources. `/digest Ungrouped` covers sources outside groups. `/digest @handle` covers one followed X account.
- Plain requests also work. Use a saved source name or handle, then add a topic or date range. If an `@handle` has one close match, the bot asks you to reply **Yes** or **No** before using it.
- **Digest → Logs → Telegram** shows timestamps, tool calls and results, search counts, retries, and delivery status for the latest request. From the repository on the Mac, run `bash bootstrap/deploy-telegram.sh history --limit 20` to list recent request outcomes.

## What you need

- **Chrome** — Chrome 116 or later and a GitHub account.
- **X posts, optional** — An X developer account and an app bearer token. Add the token as the `X_TOKEN` secret in the engine repository’s GitHub Actions settings and set the `X_API_ENABLED` variable to `manual`. Set your monthly X budget in Digest Settings.
- **Telegram, optional** — Docker on your Mac, a bot token from [BotFather](https://t.me/BotFather), your private chat ID, your Digest passphrase, and a GitHub token with read access to your state repo. For AI briefings, add one API key from Gemini, OpenAI, or Claude. The `/groups` and `/stats` commands work without an AI key.

## Get started

1. Download and unzip [the Chrome extension](digest-extension.zip). In `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose the folder with `manifest.json`.
2. [Create your own GitHub App](digest-extension/README.md#create-the-github-app-once), then enter its Client ID and slug in `digest-extension/lib/config.js`. Reload the extension, open Digest, and choose **Connect to GitHub**. Setup asks for two repo-scoped workflow tokens. Then click **+ Follow** to add a source and **Refresh** to collect posts. For help with GitHub pairing, see the [Chrome setup guide](digest-extension/README.md).
3. **Optional Telegram setup.** Tap **Start** in the bot and send it a message. Add `TELEGRAM_BOT_TOKEN` to the engine repo’s Actions secrets, then run **Actions → Digest Telegram setup → find-chat** to get your chat ID. Copy [`.env.telegram.example`](.env.telegram.example) to `.env.telegram` on the Mac and fill in the values. From the repo folder, run `bash bootstrap/deploy-telegram.sh` and try `/groups`.

To update Chrome, extract the new ZIP into the same folder and select **Reload** on the Digest card in `chrome://extensions`.

For existing setups, **Settings → Workflow tokens** replaces the old shared Actions credential. In the private engine repo, **Actions → digest → Run workflow** with reason `protect-cache` encrypts older cache snapshots and verifies each replacement before removing its plaintext copy. This workflow uses no X API reads.
