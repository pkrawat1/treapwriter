// The text of XML parts, changed in place, for what goes from one .docx into
// another as it was written (docx-page.js, docx-carry.js).
import { MAX_PAGE } from '../format-attrs.js';
import { parseXml } from './docx-xml.js';

export const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export const bytesIn = (s) => new TextEncoder().encode(s).length;
export const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const isW = (src, el) => src.startsWith('<w:', el.at[0]);
export const rawOf = (src, el) => src.slice(el.at[0], el.at[3]);
export const cut = (el) => [el.at[0], el.at[3], ''];

export function* elementsOf(node) {
  for (const el of node.kids) {
    if (typeof el === 'string') continue;
    yield el;
    yield* elementsOf(el);
  }
}

// `src` with each [from, to, text] put in place, those inside another left out.
export function edited(src, edits) {
  let out = '';
  let i = 0;
  for (const [from, to, text] of edits.sort((a, b) => a[0] - b[0])) {
    if (from < i) continue;
    out += src.slice(i, from) + text;
    i = to;
  }
  return out + src.slice(i);
}

// The part of `src` that `el` is, with `edits` that are inside of it.
export const editedPart = (src, el, edits) => edited(src.slice(0, el.at[3]), [[0, el.at[0], ''], ...edits]);

// The edit that gives `el` another w:val.
export const withVal = (src, el, val) => [el.at[0], el.at[1], src.slice(el.at[0], el.at[1]).replace(/(\sw:val\s*=\s*)(?:"[^"]*"|'[^']*')/, (_, name) => `${name}"${escape(val)}"`)];
export const withoutAttr = (tag, name) => tag.replace(new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`), '');

// The attributes of `el` that name a relationship of its part.
export const relKeys = (el) => Object.keys(el.attrs).filter((key) => (key.startsWith('r:') || key === 'o:relid') && el.attrs[key]);

// The attributes of `el` that only newer versions of Word know.
const newer = (el) => Object.keys(el.attrs).filter((key) => /:/.test(key) && !/^(w|xml):/.test(key));

// The edits that leave `el` with what every version of Word knows, as the
// rest would have to be declared where it goes.
export function bareEdits(src, el) {
  const edits = [];
  for (const x of elementsOf(el)) {
    if (!isW(src, x)) edits.push(cut(x));
    else if (newer(x).length) edits.push([x.at[0], x.at[1], newer(x).reduce(withoutAttr, src.slice(x.at[0], x.at[1]))]);
  }
  return edits;
}

// The elements `src` is, when they are only those called `names`, of w, and
// name nothing in other parts, or null.
export function plainKids(src, names) {
  if (typeof src !== 'string' || src.length > MAX_PAGE) return null;
  const whole = `<x>${src}</x>`;
  const { kids } = parseXml(whole, true).kids[0];
  const good = kids.every((el) => names.includes(el.name)) && [...elementsOf({ kids })].every((el) => isW(whole, el) && !newer(el).length);
  return good ? kids : null;
}

// Whether the prefixes in `src` stand for what the code here takes them for.
export function usualPrefixes(src) {
  const prefixes = [...src.matchAll(/\sxmlns:([\w.-]+)\s*=\s*["']([^"']*)["']/g)];
  return prefixes.every(([, prefix, uri]) => (prefix === 'w') === (uri === W) && (prefix === 'r') === (uri === OFFICE));
}

export const withoutDecl = (src) => src.replace(/^\s*<\?xml[^>]*\?>\s*/, '');

export const base64 = (bytes) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
export const fromBase64 = (data) => Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
