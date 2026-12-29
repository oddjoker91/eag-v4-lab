// Compact item times ("now", "5m", "2h", "12 Dec"). Pure: no DOM, no chrome.*.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * @param {string|number|null|undefined} when ISO string or ms
 * @param {number} [now] ms
 * @param {string} [locale] defaults to the user's locale
 * @returns {{label:string, title:string, ms:number}|null}
 */
export function relTime(when, now = Date.now(), locale = undefined) {
  const t = typeof when === 'number' ? when : Date.parse(when || '');
  if (!Number.isFinite(t)) return null;
  const diff = now - t;
  const title = new Date(t).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
  let label;
  if (diff < MIN) label = 'now'; // also slightly-future times (clock skew)
  else if (diff < HOUR) label = `${Math.floor(diff / MIN)}m`;
  else if (diff < DAY) label = `${Math.floor(diff / HOUR)}h`;
  else {
    const sameYear = new Date(t).getFullYear() === new Date(now).getFullYear();
    label = new Date(t).toLocaleDateString(locale, { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
  }
  return { label, title, ms: t };
}

/** "5m" -> "5m ago"; other labels unchanged. */
export function agoText(label) {
  return /^\d+[mh]$/.test(label) ? `${label} ago` : label;
}

/**
 * Time of an edition item: publishedAt, else first-seen (seenAt), else the edition's build time.
 * @returns {{iso:string|null, seen:boolean}}
 */
export function itemWhen(it, edition) {
  if (it?.publishedAt && Number.isFinite(Date.parse(it.publishedAt))) return { iso: it.publishedAt, seen: false };
  const s = it?.seenAt || edition?.builtAt || null;
  return { iso: s, seen: !!s };
}

/** Sort key (ms, unknown = -Infinity). */
export function itemMs(it, edition) {
  const t = Date.parse(itemWhen(it, edition).iso || '');
  return Number.isFinite(t) ? t : -Infinity;
}
