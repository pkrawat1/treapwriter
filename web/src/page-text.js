// The text of a header or footer: one line with fields in it. {page}, {pages},
// {title} and {date} are those, and {{page}} is the word in braces.

const MAX_BYTES = 256; // of an attribute's value

export const FIELDS = ['page', 'pages', 'title', 'date'];
const FIELD = /\{\{(page|pages|title|date)\}\}|\{(page|pages|title|date)\}/g;

// `text` as a list of { text } and { field }.
export function partsOf(text) {
  const out = [];
  const put = (s) => {
    if (!s) return;
    if (out.at(-1)?.text !== undefined) out.at(-1).text += s;
    else out.push({ text: s });
  };
  let at = 0;
  for (const m of text.matchAll(FIELD)) {
    put(text.slice(at, m.index));
    if (m[2]) out.push({ field: m[2] });
    else put(`{${m[1]}}`);
    at = m.index + m[0].length;
  }
  put(text.slice(at));
  return out;
}

// Text that has no field, whatever it looks like.
export const literal = (text) => text.replace(/\{(page|pages|title|date)\}/g, '{{$1}}');

// One line, no longer than an attribute can hold.
export function cleanText(text) {
  const line = String(text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\p{Cs}/gu, '\ufffd');
  const bytes = new TextEncoder();
  if (bytes.encode(line).length <= MAX_BYTES) return line;
  let out = '';
  let size = 0;
  for (const c of line) {
    size += bytes.encode(c).length;
    if (size > MAX_BYTES) break;
    out += c;
  }
  return out;
}

const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

// Whether a line reads from the right, by its first letter.
export const readsFromRight = (text) => RTL.test(/\p{L}/u.exec(text)?.[0] ?? '');
