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
2. On a web page, choose **Start capture**. Drag over the visible region and release to save it, or press **Esc** to cancel. You can continue on other sites in the same project. Each capture keeps its own source URL.
3. The popup shows the latest five captures. Choose **Open project** to see and edit every capture. Editing enables **Save note**. Drafts stay available if you close the popup, and a successful save shows **Saved**. Captures, notes, removals, and the current project update in open views in the same Chrome profile.
4. Click **×** on a capture to remove its image and notes. Save your drafts, then choose **Download notes** to download a standalone HTML file with the project’s images, notes, and source links. You can open the file offline.
5. Choose **Delete project** to remove the current project, including its captures, notes, and drafts. Create or choose another project to continue capturing.

Projects from earlier versions appear in the project picker. Projects stay in the current Chrome profile. Chrome restricts capture on pages such as the Chrome Web Store and browser settings.

The **Theme** menu defaults to **System**, which follows the light or dark preference Chrome reports. Select **Light** or **Dark** to override it in both the popup and project view.
