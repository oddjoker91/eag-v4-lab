import { getProjectExport } from "./storage.js";

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function downloadNotes(key) {
  const { project, captures } = await getProjectExport(key);
  if (!project || !captures.length) throw new Error("There are no captures to download.");
  if (captures.some(capture => capture.draft !== undefined)) {
    throw new Error("Save your draft notes before downloading.");
  }

  const page = document.implementation.createHTMLDocument(project.title);
  const charset = page.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  const viewport = page.createElement("meta");
  viewport.name = "viewport";
  viewport.content = "width=device-width, initial-scale=1";
  const style = page.createElement("style");
  style.textContent = `
    * { box-sizing: border-box; }
    body { font: 16px/1.5 system-ui, sans-serif; color: #222335; background: #f4f3f8; margin: 0; }
    main { max-width: 880px; margin: auto; padding: 24px; overflow-wrap: anywhere; }
    article { background: white; border: 1px solid #dfddeb; border-radius: 12px; margin: 20px 0; padding: 20px; }
    h2 { margin: 0 0 12px; font-size: 1rem; }
    img { display: block; max-width: 100%; height: auto; margin: auto; }
    .source { font-size: .8rem; }
    .notes { white-space: pre-wrap; }
    @media screen and (prefers-color-scheme: dark) {
      :root { color-scheme: dark; }
      body { color: #f1eefb; background: #181723; }
      article { background: #242236; border-color: #49455f; }
      a { color: #c4b6ff; }
    }
  `;
  page.head.prepend(charset, viewport);
  page.head.append(style);
  const main = page.createElement("main");
  const heading = page.createElement("h1");
  heading.textContent = project.title;
  main.append(heading);
  page.body.append(main);
  if (project.summary) {
    const card = page.createElement("article");
    const title = page.createElement("h2");
    title.textContent = "AI summary";
    const summary = page.createElement("p");
    summary.className = "notes";
    summary.textContent = project.summary;
    card.append(title, summary);
    main.append(card);
  }

  for (const [index, capture] of captures.entries()) {
    const card = page.createElement("article");
    const title = page.createElement("h2");
    title.textContent = `Capture ${index + 1}`;
    card.append(title);
    if (capture.image) {
      const image = page.createElement("img");
      image.alt = `Captured region ${index + 1}`;
      image.src = await dataUrl(capture.image);
      card.append(image);
    } else {
      const missing = page.createElement("p");
      missing.textContent = "Capture image unavailable.";
      card.append(missing);
    }
    const source = capture.referenceUrl ?? project.url;
    if (source) {
      const reference = page.createElement("p");
      reference.className = "source";
      const link = page.createElement("a");
      link.href = source;
      link.textContent = source;
      reference.append("Source ", link);
      card.append(reference);
    }
    if (capture.notes) {
      const notes = page.createElement("p");
      notes.className = "notes";
      notes.textContent = capture.notes;
      card.append(notes);
    }
    main.append(card);
  }

  const file = new Blob(["<!doctype html>\n", page.documentElement.outerHTML], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  const name = project.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 80);
  link.href = url;
  link.download = `${name || "web-notes"}.html`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
