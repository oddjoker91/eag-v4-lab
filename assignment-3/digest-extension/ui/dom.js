// Tiny DOM helpers. Data is only ever set via textContent / safe attributes.

/**
 * @param {string} tag
 * @param {Record<string, any>|null} [props] class, text, title, type, value, placeholder, on* handlers, dataset, attrs
 * @param {...(Node|string|null|undefined|false)} kids
 * @returns {HTMLElement}
 */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'attrs') for (const [a, av] of Object.entries(v)) el.setAttribute(a, String(av));
    else if (['value', 'checked', 'disabled', 'type', 'placeholder', 'title', 'rows', 'min', 'max', 'step', 'autocomplete', 'id', 'htmlFor', 'tabIndex'].includes(k)) el[k] = v;
    else throw new Error('h(): unsupported prop ' + k);
  }
  for (const c of kids) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

/** replaceChildren that skips null/undefined/false (never renders "null"). @param {Element} el @param {...any} kids */
export function put(el, ...kids) {
  el.replaceChildren(...kids.filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : String(c))));
  return el;
}

/** @param {unknown} u @returns {string|null} only http(s) URLs */
export function safeUrl(u) {
  if (typeof u !== 'string') return null;
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch { return null; }
}

/** @param {string} url */
export function openTab(url) {
  const safe = safeUrl(url);
  if (safe) chrome.tabs.create({ url: safe, active: true });
}

let toastTimer = 0;
/**
 * One toast at a time; auto-dismiss after 4 s (6 s with an action). ✕ closes.
 * @param {string} msg @param {{label:string, fn:() => void}} [action]
 */
export function toast(msg, action) {
  const box = document.getElementById('toast');
  const close = () => { clearTimeout(toastTimer); box.hidden = true; box.replaceChildren(); };
  put(box,
    h('span', { class: 'f1', text: msg == null ? '' : String(msg) }),
    action?.label ? h('button', { class: 'link', text: action.label, onclick: () => { close(); action.fn(); } }) : null,
    h('button', { class: 'ic tx', text: '✕', title: 'Close', onclick: close }));
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(close, action?.label ? 6000 : 4000);
}

/** Show a bottom sheet. Returns a close function. @param {string} title @param {Node[]} body */
export function sheet(title, body) {
  const root = document.getElementById('sheet');
  const close = () => { root.hidden = true; root.replaceChildren(); };
  put(root,
    h('div', { class: 'scrim', onclick: close }),
    h('div', { class: 'sheet' },
      h('div', { class: 'hd' }, h('button', { class: 'ic', text: '✕', title: 'Close', onclick: close }), h('b', { text: title })),
      h('div', { class: 'sheet-body' }, ...body.filter((c) => c != null && c !== false)))
  );
  root.hidden = false;
  return close;
}

/**
 * In-panel confirm (window.confirm is unreliable in side panels). Resolves true on OK.
 * @param {string} title @param {string} text @param {string} [okLabel] @param {boolean} [danger]
 * @returns {Promise<boolean>}
 */
export function ask(title, text, okLabel = 'OK', danger = false) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; close(); resolve(v); };
    const close = sheet(title, [
      h('p', { class: 'm', text }),
      h('div', { class: 'actions' },
        h('button', { class: 'btn ghost', text: 'Cancel', onclick: () => finish(false) }),
        h('button', { class: danger ? 'btn danger' : 'btn', text: okLabel, onclick: () => finish(true) })),
    ]);
    // scrim / ✕ close the sheet without a choice
    const root = document.getElementById('sheet');
    const obs = new MutationObserver(() => { if (root.hidden) { obs.disconnect(); if (!done) { done = true; resolve(false); } } });
    obs.observe(root, { attributes: true, attributeFilter: ['hidden'] });
  });
}

/** Segmented control. @param {{value:string,label:string}[]} opts @param {string} cur @param {(v:string)=>void} onPick */
export function seg(opts, cur, onPick) {
  return h('span', { class: 'seg' }, ...opts.map((o) =>
    h('button', { class: o.value === cur ? 'on' : '', text: o.label, onclick: () => onPick(o.value) })));
}

export function platformIcon(p) {
  return { youtube: '▶', x: '𝕏', reddit: '◉', rss: '◈', web: '◎' }[p] || '•';
}
