// Pure helpers for rich formatting in the DOM view: render-time sanitising
// of valued marks, link extents over a leaf's spans, URL detection for
// autolink, and list indent levels. No DOM access, so node tests cover them.
//
// The core validates mark values when they are set locally, but a peer or a
// paste can still deliver anything the wire format carries, so every value
// is checked again here before it reaches an attribute or a style.

export const MARK_STRIKE = 16;
export const MARK_SUB = 32;
export const MARK_SUP = 64;
export const TASK = 14;
export const MAX_INDENT = 8;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
// A bare host such as example.com or www.example.com/path, which every word
// processor turns into an https link.
const BARE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#][^\s]*)?$/i;
const EMAIL = /^[^\s@/:]+@[^\s@/:]+\.[a-z]{2,63}$/i;

// The href to render for a link value, or null to render it inert. Only
// http(s), mailto and tel survive; anything with another scheme (file:,
// javascript:, a scheme hidden behind whitespace) is dropped.
export function safeHref(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > 2048 || CONTROL.test(v) || /\s/.test(v)) return null;
  if (v.startsWith('#')) return v;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(v);
  if (m) {
    if (!SAFE_SCHEMES.has(m[1].toLowerCase())) return null;
    // "localhost:3000" parses as a scheme; only real schemes reach here.
    return v;
  }
  if (EMAIL.test(v)) return `mailto:${v}`;
  if (BARE_HOST.test(v)) return `https://${v}`;
  return null;
}

// What a user typed into the link box, as the value to store: a bare host
// gains https://, an address gains mailto:. Null when it would not render.
export function normalizeUserUrl(input) {
  return safeHref(input);
}

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NAMED = /^[a-z]{3,24}$/i;
const FUNC = /^(?:rgba?|hsla?)\(\s*[-+]?[\d.]+%?(?:\s*[,/\s]\s*[-+]?[\d.]+%?){2,3}\s*\)$/i;

// Text and highlight colours: hex, a CSS colour name, or rgb()/hsl() with
// numbers only. Other functions (expression(), url(), var()) never pass.
export function safeColor(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (v.length > 64) return null;
  return HEX.test(v) || NAMED.test(v) || FUNC.test(v) ? v : null;
}

export function safeFont(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v && v.length <= 128 && /^[A-Za-z0-9 ,'"_-]+$/.test(v) ? v : null;
}

export function safeSize(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{1,3}(?:\.\d{1,2})?)(pt|px)$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 && n <= 400 ? `${m[1]}${m[2]}` : null;
}

// Inline styles for a run's valued marks, already sanitised: [prop, value]
// pairs for el.style. Empty when nothing survives.
export function runStyles(attrs) {
  if (!attrs) return [];
  const out = [];
  const color = safeColor(attrs.color);
  if (color) out.push(['color', color]);
  const hl = safeColor(attrs.highlight);
  if (hl) out.push(['backgroundColor', hl]);
  const font = safeFont(attrs.font);
  if (font) out.push(['fontFamily', font]);
  const size = safeSize(attrs.size);
  if (size) out.push(['fontSize', size]);
  return out;
}

export function attrsKey(attrs) {
  if (!attrs) return '';
  const keys = Object.keys(attrs);
  if (!keys.length) return '';
  keys.sort();
  return keys.map((k) => `${k}=${attrs[k]}`).join('\u0001');
}

export function indentOf(attrs) {
  const n = Number(attrs?.indent);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_INDENT) : 0;
}

export const ALIGNS = ['left', 'center', 'right', 'justify'];

export function alignOf(attrs) {
  return ALIGNS.includes(attrs?.align) ? attrs.align : null;
}

export function safeLang(value) {
  return typeof value === 'string' && value.length <= 64 && /^[A-Za-z0-9+\-#._]+$/.test(value) ? value : null;
}

// Where the picture `row` links to, or null. Its text is one thing to the
// user, so what a link on a part of it is about is up to where it starts.
export const atomLink = (row) => (row.atom?.type === 'image' && row.spans[0]?.[3]?.link) || null;

// The link touching leaf offset `off` (the character before it first, then
// the one after), widened over neighbouring spans with the same href, as
// leaf offsets {from, to, href}. Null when neither side is linked.
export function linkExtent(text, spans, off) {
  const pieces = [];
  let pos = 0;
  for (const sp of spans) {
    if (pos >= text.length) break;
    const end = Math.min(text.length, pos + sp[0]);
    if (end > pos) pieces.push({ from: pos, to: end, href: sp[3]?.link ?? null });
    pos += sp[0];
  }
  const at = (o) => pieces.findIndex((p) => p.from <= o && o < p.to);
  let i = off > 0 ? at(off - 1) : -1;
  if (i < 0 || !pieces[i].href) i = at(off);
  if (i < 0 || !pieces[i].href) return null;
  const href = pieces[i].href;
  let a = i;
  let b = i;
  while (a > 0 && pieces[a - 1].href === href) a--;
  while (b + 1 < pieces.length && pieces[b + 1].href === href) b++;
  return { from: pieces[a].from, to: pieces[b].to, href };
}

// One valued mark's value over leaf offsets [from, to): the value when every
// character carries the same one, else null. An empty range reads the
// character before it, as typing would.
export const uniformAttr = (...range) => valueIn(...range) ?? null;

// The same, undefined where the values differ.
export function valueIn(text, spans, from, to, key) {
  if (from === to) {
    if (from === 0) return null;
    from -= 1;
  }
  let value;
  let pos = 0;
  for (const sp of spans) {
    const end = Math.min(text.length, pos + sp[0]);
    if (end > from && pos < to && end > pos) {
      const v = sp[3]?.[key] ?? null;
      if (value === undefined) value = v;
      else if (value !== v) return undefined;
    }
    pos += sp[0];
    if (pos >= to) break;
  }
  return value ?? null;
}

// Where a URL somebody types may start. Chinese, Japanese and Thai put no space
// before one, nor before the text that goes on after it, so there it ends at
// their first sign.
export const URL_STARTS = String.raw`(?:^|[\s(<["'\p{scx=Hani}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\uff01-\uff0f\uff1a-\uff20])(?=https?:\/\/|www\.|mailto:)`;
const TYPED_URL = new RegExp(`${URL_STARTS}([^\\s<>"]+)$`, 'iu');
// The dagger is a reference to a note (see notes.js), which is none of the URL.
const WIDE_SIGN = /[\u3001\u3002\u3008-\u3011\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f\u2020]/;

// Autolink: the URL that ends `text` (after trailing punctuation is peeled
// off), as {start, end, href} offsets into `text`, or null. Recognises
// http(s)://, www. and mailto: the way Docs and Word do on space or Enter.
export function trailingUrl(text) {
  const m = TYPED_URL.exec(text);
  if (!m) return null;
  let [url] = m[1].split(WIDE_SIGN);
  // A sentence often ends right after a link; the full stop is not part
  // of it. A closing bracket is kept only when the URL opened one.
  for (;;) {
    const last = url[url.length - 1];
    if ('.,;:!?\'"\u060c\u061b\u061f\u06d4\u0964'.includes(last)) url = url.slice(0, -1);
    else if (last === ')' && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1);
    else break;
  }
  if (/^(?:https?:\/\/|www\.|mailto:)$/i.test(url)) return null;
  const href = safeHref(/^www\./i.test(url) ? `https://${url}` : url);
  if (!href) return null;
  const start = text.length - m[1].length;
  return { start, end: start + url.length, href };
}
