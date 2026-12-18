# Web Notes

A standalone Chrome extension for gathering web screenshots into slide-style projects. Each slide contains a cropped image, a link to the URL at capture time, and editable notes. Captures appear in the order you save them.

## Install

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** and click **Load unpacked**.
3. Select this `web-notes` folder, which contains `manifest.json`.
4. Use Chrome’s Extensions menu to open **Web Notes**. Pin it for quick access.

If you already installed the extension under its previous name, copy these files into the original unpacked folder and click **Reload** on its extension card. Keeping the original folder path keeps Chrome’s extension ID and your existing projects.

## Use

1. On a web page or YouTube video, open the extension and click **Start capture**.
2. Drag across the visible region you want to save. Release to save it, or press **Esc** to cancel.
3. Reopen the extension and write notes beneath a capture. Notes save as you type. Choose **Open project** for a larger, slide-style view.
4. Return to the source page to add more captures. Every new capture gets the URL shown when it was taken.

Projects are stored in the current Chrome profile. YouTube watch, Shorts, live, and embed links share a project when they identify the same video. Other pages are grouped by URL, including query parameters and hash-based app routes. The extension supports ordinary HTTP and HTTPS pages. Chrome restricts injection on pages such as the Chrome Web Store and browser settings.
