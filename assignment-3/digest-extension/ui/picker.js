// Compact group picker: search, up to 5 matching groups as a checkable list, "+ New group" row, one-line summary.
import { h, put } from './dom.js';

const MAX_ROWS = 5;

/**
 * @param {{
 *   groups:any[], isOn:(id:string)=>boolean, recent?:string[],
 *   onToggle:(g:any, on:boolean)=>Promise<void>|void, onCreate:(name:string)=>Promise<void>|void,
 * }} o
 * @returns {HTMLElement}
 */
export function groupPicker(o) {
  const summary = h('div', { class: 'm pick-sum' });
  const search = h('input', { class: 'in', placeholder: 'Search or create a group', autocomplete: 'off' });
  const list = h('div', { class: 'pick' });
  let busy = false;
  const run = async (fn) => {
    if (busy) return;
    busy = true;
    try { await fn(); } finally { busy = false; draw(); }
  };
  const rank = (g) => {
    const r = (o.recent || []).indexOf(g.id);
    return [o.isOn(g.id) ? 0 : 1, r < 0 ? 1e6 : r, g.pinned ? 0 : 1, String(g.name || '').toLowerCase()];
  };
  const cmp = (a, b) => {
    const x = rank(a), y = rank(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  };
  function draw() {
    const on = o.groups.filter((g) => o.isOn(g.id));
    summary.textContent = on.length ? `In: ${on.map((g) => g.name || 'Group').join(', ')}` : 'Not in any group';
    const q = search.value.trim();
    const ql = q.toLowerCase();
    const rows = o.groups.filter((g) => !ql || String(g.name || '').toLowerCase().includes(ql)).sort(cmp).slice(0, MAX_ROWS);
    const exact = o.groups.some((g) => String(g.name || '').toLowerCase() === ql);
    put(list,
      ...rows.map((g) => {
        const cb = h('input', { type: 'checkbox', checked: o.isOn(g.id) });
        cb.addEventListener('change', () => run(() => o.onToggle(g, cb.checked)));
        return h('label', { class: 'check' }, cb, h('span', { text: `${g.emoji || '📁'} ${g.name || 'Group'}` }));
      }),
      !rows.length && !q ? h('div', { class: 'm', text: 'No groups yet. Type a name to create one.' }) : null,
      q && !exact ? h('button', { class: 'check link', text: `+ New group "${q.slice(0, 60)}"`, onclick: () => run(async () => { await o.onCreate(q.slice(0, 60)); search.value = ''; }) }) : null);
  }
  search.addEventListener('input', draw);
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = search.value.trim();
    if (q && !o.groups.some((g) => String(g.name || '').toLowerCase() === q.toLowerCase())) run(async () => { await o.onCreate(q.slice(0, 60)); search.value = ''; });
  });
  draw();
  const root = h('div', null, summary, search, list);
  /** call after outside changes */
  root.redraw = draw;
  return root;
}
