# Web Notes

A standalone Chrome extension for researching across websites. Capture a region of any supported web page and save it to a project with notes and a clickable source link.

## Install

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** and click **Load unpacked**.
3. Select the folder containing `manifest.json`. If you downloaded the ZIP, extract it first.
4. Open **Web Notes** from Chrome’s Extensions menu. Pin it for quick access.

If you already have Web Notes installed, extract the updated files into the original unpacked folder and click **Reload** on its card. Keeping the original folder path keeps Chrome’s extension ID and your existing projects.

## Use

1. Open Web Notes and click **New project** to enter your own name, or choose an existing project from the picker.
2. On a web page, choose **Capture**. Drag over the visible region and release to save it, or press **Esc** to cancel. You can continue on other sites in the same project. Each capture keeps its own source URL.
3. The popup shows the latest five captures. Choose **Open project** to see and edit every capture. Editing enables **Save note**. Drafts stay available if you close the popup, and a successful save shows **Saved**. Captures, notes, removals, and the current project update in open views in the same Chrome profile.
4. Click **×** on a capture to remove its image and notes. Save your drafts, then choose **Download** to download a standalone HTML file with the project’s images, notes, and source links. You can open the file offline.
5. Choose **Delete** to remove the current project, including its captures, notes, and drafts. Create or choose another project to continue capturing.

Projects from earlier versions appear in the project picker. Projects stay in the current Chrome profile. Chrome restricts capture on pages such as the Chrome Web Store and browser settings.

To start a capture directly from the keyboard, press **Control+Shift+S** on a Mac or **Alt+Shift+S** on other platforms. You can change the binding at `chrome://extensions/shortcuts`.

The **Theme** slider has **Light** and **Dark** positions. Web Notes uses Chrome’s current theme the first time, then remembers your choice in both the popup and project view.

## AI summaries

Choose **Enable AI** to open AI settings. Pick **OpenAI**, **Gemini**, **Claude**, or **Chrome on-device**, then choose **Save and enable**. The Web Notes button becomes **AI summary**. Choose **Change provider** inside the summary dialog to switch providers, replace or remove a saved key, or turn AI off.

Choose **AI summary**, select saved notes, screenshots, or both, then click **Generate**. The preview streams as bullet points arrive. The validated result appears at the end of the project and its download. Use **Re-generate** to replace it, or edit it in the dialog and choose **Save summary**. Capture images and original notes stay as they were.

Each model reply uses a JSON object with a `bullets` array containing one to six non-empty strings. Web Notes validates every reply and retries once with the validation error before showing a failure.

Open **Benchmark** in the summary dialog after saving a Gemini API key. It runs five synthetic cases on both Gemini 4 Hydrogen and Gemini 3.8 Flash with low thinking, using the same streaming preview, validation, and retry logic as summaries. Download the Markdown report for success rates, first-pass valid JSON, retries, median time to the first bullet, total latency, and estimated standard-tier cost. The benchmark sends only synthetic inputs and saves the latest completed report in this Chrome profile.

Chrome on-device AI may need to download a model on supported devices. Online providers use separate API keys and receive the selected material when you generate a summary. Web Notes saves keys in this Chrome profile, separately from Assignment 2.
