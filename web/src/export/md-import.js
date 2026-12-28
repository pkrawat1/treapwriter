// Markdown (CommonMark plus the GFM tables, task lists and strikethrough the
// exporter writes) to an HTML string. The HTML then goes through the
// clipboard parser, which is the single place that decides what may enter the
// document, so this file can stay a plain converter: every tag it emits is
// re-read by htmlToIR and anything outside its allowlist is dropped there.
//
// Out of scope: reference-style links, nested blocks inside list items
// (their lines read as part of the item's text), HTML blocks.
import { githubSlug } from '../anchors.js';

const esc = (s) => s.replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Code shows an entity as it is written.
const escCode = (s) => esc(s.replace(/&/g, '&amp;'));
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
// Those that esc() makes. Any other is punctuation, which no address has.
const unescape = (s) => s.replace(/&(?:#?\w+);/g, (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' })[m] ?? '');

// The patterns here read files from anywhere, so none of them may try a
// long run of one character from each of its places in turn: a megabyte of
// "[a](" or of spaces took minutes that way. Where a pattern alone cannot
// say it in one pass, a few lines of code around it do.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_OPEN = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const HR = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)/;
const COMMENT = /^ *<!--.*?--> *$/;
const TABLE_SEP = /^ *\|? *:?-+:?(?: *\| *:?-+:?)* *\|? *$/;

const ALLOWED_TAGS = /<\/?(?:u|sub|sup|br|kbd|mark|ins|strong|em|b|i|s|del)\s*\/?>/gi;

const SPACE = /\s/;
const PUNCTUATION = /[\p{P}\p{S}]/u;

// [fence, language] of a line that opens a code block: nothing after the
// fence may hold a backtick.
function fenceOf(line) {
  const m = FENCE_OPEN.exec(line);
  if (!m) return null;
  const info = line.slice(m[0].length);
  return info.includes('`') ? null : [m[1], /^\s*(\S*)/.exec(info)[1]];
}

const isBlank = (c) => c === ' ' || c === '\t';

// The text of an ATX heading line, or null: what follows the hashes, less the
// spaces around it and a closing run of hashes that has a space before it.
function headingOf(line) {
  const m = HEADING_OPEN.exec(line);
  if (!m || /[\u2028\u2029]/.test(line)) return null;
  const from = m[0].length;
  let end = line.length;
  while (end > from && isBlank(line[end - 1])) end--;
  let hashes = end;
  while (hashes > from && line[hashes - 1] === '#') hashes--;
  if (hashes < end && hashes > from && isBlank(line[hashes - 1])) {
    end = hashes;
    while (end > from && isBlank(line[end - 1])) end--;
  }
  return { level: m[1].length, text: line.slice(from, end) };
}

const IMAGE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/y;
const LINK = /\[([^\]]+)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/y;
const ADDRESS_END = /[)\s>]/;

// `s` with every match of `re`, which is IMAGE or LINK, replaced by what `fn`
// makes of it: s.replace() with the pattern, in one pass. Every opener before
// a "]" reads on to that same one, and every address that runs through one
// place ends at the same character, so one that is no link there says so for
// all of them.
function replaceLinks(s, re, fn) {
  const open = re === IMAGE ? '![' : '[';
  let out = '';
  let done = 0;
  let deadFrom = 0;
  let deadTo = -1;
  for (let i = 0; ;) {
    const p = s.indexOf(open, i);
    const close = p < 0 ? -1 : s.indexOf(']', p + open.length);
    if (close < 0) break;
    i = close + 1;
    if (s[i] !== '(' || (re === LINK && close === p + 1)) continue;
    let address = i + 1;
    while (address < s.length && SPACE.test(s[address])) address++;
    if (address >= deadFrom && address <= deadTo) continue;
    re.lastIndex = p;
    const m = re.exec(s);
    if (m) {
      out += s.slice(done, p) + fn(...m);
      done = i = re.lastIndex;
      continue;
    }
    deadFrom = address;
    deadTo = address;
    while (deadTo < s.length && !ADDRESS_END.test(s[deadTo])) deadTo++;
  }
  return out + s.slice(done);
}

const STRIKE = /~~(?=\S)([\s\S]+?)(?<=\S)~~/y;

// ~~struck~~ as s.replace() with the pattern finds it. An opener that finds
// no closer ends the search: those after it look for the same ones.
function strikeToHtml(s) {
  let out = '';
  let done = 0;
  for (let i = s.indexOf('~~'); i >= 0; i = s.indexOf('~~', i)) {
    STRIKE.lastIndex = i;
    const m = STRIKE.exec(s);
    if (m) {
      out += `${s.slice(done, i)}<s>${m[1]}</s>`;
      done = i = STRIKE.lastIndex;
    } else if (i + 2 < s.length && !SPACE.test(s[i + 2])) {
      break;
    } else {
      i++;
    }
  }
  return out + s.slice(done);
}

// Emphasis as CommonMark reads it: a run of * or _ may open when it leans on
// the text after it and close when it leans on the text before it, and a run
// of _ inside a word does neither, so snake_case stays as it is. `isSpace(i)`
// says whether the placeholder at `i` stands for a line break.
function emphasisToHtml(s, isSpace) {
  const parts = [];
  const runs = [];
  const sideOf = (c, at) => {
    if (c === undefined || SPACE.test(c)) return 'space';
    if (c === '\u0000') return isSpace(at) ? 'space' : 'punctuation';
    return PUNCTUATION.test(c) ? 'punctuation' : 'word';
  };
  let from = 0;
  for (const m of s.matchAll(/\*+|_+/g)) {
    const at = m.index;
    const end = at + m[0].length;
    const lead = at > 1 && /[\udc00-\udfff]/.test(s[at - 1]) ? s.slice(at - 2, at) : s[at - 1];
    const before = sideOf(lead, lead === '\u0000' ? s.lastIndexOf('\u0000', at - 2) : 0);
    const after = sideOf(end < s.length ? String.fromCodePoint(s.codePointAt(end)) : undefined, end);
    const left = after !== 'space' && (after === 'word' || before !== 'word');
    const right = before !== 'space' && (before === 'word' || after !== 'word');
    const inWord = m[0][0] === '_';
    parts.push(s.slice(from, at));
    const run = {
      char: m[0][0],
      size: m[0].length,
      left: m[0].length,
      opens: left && (!inWord || !right || before === 'punctuation'),
      closes: right && (!inWord || !left || after === 'punctuation'),
      head: '',
      tail: '',
      slot: parts.push('') - 1,
    };
    runs.push(run);
    from = end;
  }
  if (!runs.length) return s;
  parts.push(s.slice(from));

  // Runs that can still open, oldest first. `floor` remembers where a search
  // that found nothing began, so a long line of stray asterisks stays cheap.
  const open = [];
  const floor = new Map();
  for (const run of runs) {
    while (run.closes && run.left) {
      const key = `${run.char}${run.opens}${run.size % 3}`;
      const stop = floor.get(key) ?? 0;
      let k = open.length - 1;
      for (; k >= stop; k--) {
        const o = open[k];
        if (o.char !== run.char) continue;
        // `*a**b*` is one emphasis holding two asterisks, not two.
        const clash = (o.closes || run.opens) && (o.size + run.size) % 3 === 0 && (o.size % 3 !== 0 || run.size % 3 !== 0);
        if (!clash) break;
      }
      if (k < stop) {
        floor.set(key, open.length);
        break;
      }
      const o = open[k];
      const strong = o.left > 1 && run.left > 1;
      open.length = k + 1;
      for (const [f, at] of floor) if (at > open.length) floor.set(f, open.length);
      o.tail = (strong ? '<strong>' : '<em>') + o.tail;
      run.head += strong ? '</strong>' : '</em>';
      o.left -= strong ? 2 : 1;
      run.left -= strong ? 2 : 1;
      if (!o.left) open.pop();
    }
    if (run.opens && run.left) open.push(run);
  }
  for (const r of runs) parts[r.slot] = r.head + r.char.repeat(r.left) + r.tail;
  return parts.join('');
}

// The notes of the file that is read, by their labels, while its text is.
let notes = null;

const NOTE = /^ {0,3}\[\^([^\]\s]{1,200})\]:(.*)$/;
// How the exporter tells an endnote.
const ENDNOTE = /^end-\d+$/;

function referenceTo(note) {
  note.used = true;
  return `<sup><a role="doc-noteref" href="#${note.name}">1</a></sup>`;
}

// Takes the notes out of `lines`: { text, found }, each note with its lines.
// What is set in below a note belongs to it.
function takeNotes(lines) {
  const text = [];
  const found = new Map();
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (line.trim().startsWith(fence) && /^(`+|~+)$/.test(line.trim())) fence = null;
    } else fence = fenceOf(line)?.[0] ?? null;
    const m = !fence && NOTE.exec(line);
    if (!m || found.has(m[1])) {
      text.push(line);
      continue;
    }
    const own = [m[2].trimStart()];
    for (let k = i + 1; k < lines.length; k++) {
      const next = lines[k];
      if (next.trim() === '') continue;
      const inside = /^ {4}/.test(next);
      if (!inside && (k > i + 1 || !own[0] || NOTE.test(next) || startsBlock(next))) break;
      while (i + 1 < k) {
        own.push('');
        i++;
      }
      own.push(inside ? next.slice(4) : next);
      i = k;
    }
    const kind = ENDNOTE.test(m[1]) ? 'en' : 'fn';
    found.set(m[1], { label: m[1], name: `${kind}-md${found.size}`, lines: own, used: false });
    // The paragraphs on both sides stay two.
    text.push('');
  }
  return { text, found };
}

// Inline markup. Code spans, escapes, links and raw tags are lifted out into
// placeholders first so the emphasis rules cannot reach into them.
export function inlineToHtml(src) {
  const stash = [];
  const hold = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  // A NUL in the file would read as a placeholder.
  let s = src.replace(/\u0000/g, '\ufffd');
  // In one pass, since an escaped backtick opens no code span and a backslash
  // inside one is itself.
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|<>~&:])|(?<!(?<!\\)`)(`+)(?!`)([\s\S]*?[^`])\2(?!`)/g, (m, c, _t, code) => (
    hold(c ? esc(c) : `<code>${escCode(code.replace(/^ (.*) $/s, '$1'))}</code>`)
  ));
  if (notes) s = s.replace(/\[\^([^\]\s]{1,200})\]/g, (m, label) => (notes.has(label) ? hold(referenceTo(notes.get(label))) : m));
  // Up to the last ">", after which no tag can end.
  const tags = s.lastIndexOf('>') + 1;
  s = s.slice(0, tags).replace(/<img\b[^>]*>/gi, (m) => hold(m)) + s.slice(tags);
  s = s.replace(ALLOWED_TAGS, (m) => hold(m.toLowerCase()));
  s = s.replace(/<a (?:id|name)="[^"<>]*"><\/a>/g, (m) => hold(m));
  s = s.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, (m, url) => hold(`<a href="${escAttr(url)}">${esc(url)}</a>`));
  s = esc(s);
  s = s.replace(/(?<! ) {2,}\n|\\\n/g, () => hold('<br>'));
  s = replaceLinks(s, IMAGE, (m, alt, url) => hold(`<img src="${escAttr(url)}" alt="${escAttr(alt)}">`));
  s = replaceLinks(s, LINK, (m, text, url) => `${hold(`<a href="${escAttr(decodeURIComponentSafe(url))}">`)}${text}${hold('</a>')}`);
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+?)(?=[.,;:!?)]*(?:\s|$))/g, (m, pre, url) => `${pre}${hold(`<a href="${escAttr(url)}">${url}</a>`)}`);
  s = emphasisToHtml(s, (at) => stash[parseInt(s.slice(at + 1), 10)] === '<br>');
  s = strikeToHtml(s);
  s = s.replace(/\n/g, ' ');
  // Placeholders can nest (a link around code), so unstash until none remain.
  for (let guard = 0; guard < 8 && s.includes('\u0000'); guard++) s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => stash[i]);
  return s;
}

function decodeURIComponentSafe(u) {
  try {
    return decodeURI(u);
  } catch {
    return u;
  }
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += s[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

const CELL_RULE = /(?:<br\s*\/?>)?(?<!\\)<hr\s*\/?>(?:<br\s*\/?>)?/i;

// `marks` are the cells of the row of dashes, whose colons align a column.
function tableHtml(rows, marks) {
  const cols = Math.max(...rows.map((r) => r.length));
  const align = marks.map((m) => (/^:.*:$/.test(m) ? 'center' : /:$/.test(m) ? 'right' : ''));
  const rowHtml = (row, tag) => {
    let out = '<tr>';
    for (let c = 0; c < cols; c++) {
      const style = align[c] ? ` style="text-align:${align[c]}"` : '';
      const parts = (row[c] ?? '').split(CELL_RULE).map((part) => inlineToHtml(part.replace(/<br\s*\/?>/gi, '  \n')));
      out += `<${tag}${style}>${parts.join('<hr>')}</${tag}>`;
    }
    return `${out}</tr>`;
  };
  return `<table><thead>${rowHtml(rows[0], 'th')}</thead><tbody>${rows.slice(1).map((r) => rowHtml(r, 'td')).join('')}</tbody></table>`;
}

function itemKind(marker, body) {
  if (/^\d/.test(marker)) return { tag: 'ol', body };
  const m = /^\[([ xX])\] +(.*)$/s.exec(body);
  if (m) return { tag: 'task', checked: m[1] !== ' ', body: m[2] };
  return { tag: 'ul', body };
}

function listHtml(lines, start) {
  const items = [];
  const stack = [];
  let restart = false;
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (endsPage(line)) break;
    // A comment between two items starts the numbering over.
    if (COMMENT.test(line)) {
      restart = true;
      continue;
    }
    if (HR.test(line)) break;
    const m = ITEM.exec(line);
    if (m) {
      const ind = m[1].replace(/\t/g, '    ').length;
      while (stack.length && ind < stack[stack.length - 1]) stack.pop();
      const level = Math.min(stack.length, 8);
      stack.push(ind + m[2].length + 1);
      const number = /^\d/.test(m[2]) ? Number.parseInt(m[2], 10) : null;
      items.push({ level, number, restart, ...itemKind(m[2], line.slice(m[0].length)) });
      restart = false;
    } else if (line.trim() === '') {
      // A blank line ends the list unless an indented line or another item follows.
      let k = i + 1;
      while (k < lines.length && lines[k].trim() === '') k++;
      const next = lines[k];
      if (!next || !(ITEM.test(next) || /^ {2,}\S/.test(next))) break;
    } else if (/^ {2,}\S/.test(line) || (items.length && !startsBlock(line))) {
      items[items.length - 1].body += `\n${line.trimStart()}`;
    } else {
      break;
    }
  }
  let out = '';
  const open = [];
  const close = () => {
    const t = open.pop();
    if (t.li) out += '</li>';
    out += t.tag === 'ol' ? '</ol>' : '</ul>';
  };
  for (const it of items) {
    while (open.length > it.level + 1) close();
    if (open.length === it.level + 1 && (open[it.level].tag !== it.tag || it.restart)) close();
    while (open.length < it.level + 1) {
      const parent = open[open.length - 1];
      if (parent && !parent.li) {
        out += '<li>';
        parent.li = true;
      }
      const from = open.length === it.level && it.number !== null && it.number !== 1 ? ` start="${it.number}"` : '';
      out += it.tag === 'ol' ? `<ol${from}>` : it.tag === 'task' ? '<ul data-type="taskList">' : '<ul>';
      open.push({ tag: it.tag, li: false });
    }
    const top = open[open.length - 1];
    if (top.li) out += '</li>';
    out += it.tag === 'task' ? `<li data-type="taskItem"${it.checked ? ' data-checked="true"' : ''}>` : '<li>';
    out += inlineToHtml(it.body);
    top.li = true;
  }
  while (open.length) close();
  return { html: out, next: i };
}

// The ways to ask for a new page that Markdown is written with: HTML, that of
// CKEditor among it, LaTeX and a comment.
const NEW_PAGE = new RegExp([
  String.raw`^ {0,3}(?:<(div|p|hr|br)\b[^<>]*\bbreak-(?:before|after)\s*:\s*(?:always|page)\b[^<>]*>(?:(?:<span[^<>]*>)?(?:\s|&nbsp;)*(?:</span>)?</\1>)?`,
  String.raw`\\(?:newpage|pagebreak|clearpage)(?:\{\})?`,
  String.raw`<!--\s*(?:page-?break|newpage)\s*-->)\s*$`,
].join('|'), 'i');
const endsPage = (line) => line.length < 300 && NEW_PAGE.test(line);

function startsBlock(line) {
  return Boolean(fenceOf(line) || headingOf(line)) || endsPage(line) || HR.test(line) || QUOTE.test(line) || ITEM.test(line) || COMMENT.test(line);
}

export function markdownToHtml(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const { text, found } = takeNotes(lines);
  notes = found.size ? found : null;
  let html;
  try {
    html = blockHtml(text);
  } finally {
    notes = null;
  }
  // One that nothing refers to is still text of the file.
  for (const n of found.values()) if (!n.used) html += blockHtml([`[^${n.label}]: ${n.lines[0]}`, ...n.lines.slice(1)]);
  const list = [...found.values()].filter((n) => n.used).map((n) => `<li id="${n.name}">${blockHtml(n.lines)}</li>`);
  if (list.length) html += `<section role="doc-endnotes"><ol>${list.join('')}</ol></section>`;
  // A heading's address is its words, for the links that lead to it.
  if (!html.includes('href="#')) return html;
  const seen = new Map();
  return html.replace(/<h([1-6])>([^]*?)<\/h\1>/g, (m, level, inner) => {
    const text = unescape(inner.replace(/<sup><a role="doc-noteref"[^>]*>1<\/a><\/sup>|<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    return text ? `<h${level} id="${escAttr(githubSlug(text, seen))}">${inner}</h${level}>` : m;
  });
}

// Quotes inside quotes that are still read as quotes. A line of a hundred
// thousand ">" is one call deep for each, more than there is room for, and
// the document keeps one level of quote however many a file has.
const MAX_QUOTES = 32;

function blockHtml(lines, quotes = 0) {
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (endsPage(line)) {
      out += '<div style="page-break-after:always"></div>';
      i++;
      continue;
    }
    if (line.trim() === '' || COMMENT.test(line)) {
      i++;
      continue;
    }
    let m = fenceOf(line);
    if (m) {
      const [fence, lang] = m;
      const code = [];
      for (i++; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t.startsWith(fence[0].repeat(fence.length)) && /^(`+|~+)$/.test(t)) break;
        code.push(lines[i]);
      }
      i++;
      const cls = lang ? ` class="language-${escAttr(lang)}"` : '';
      out += `<pre${lang ? ` data-lang="${escAttr(lang)}"` : ''}><code${cls}>${escCode(code.join('\n'))}</code></pre>`;
      continue;
    }
    if (HR.test(line)) {
      out += '<hr>';
      i++;
      continue;
    }
    m = headingOf(line);
    if (m) {
      out += `<h${m.level}>${inlineToHtml(m.text)}</h${m.level}>`;
      i++;
      continue;
    }
    if (QUOTE.test(line) && quotes < MAX_QUOTES) {
      const inner = [];
      for (; i < lines.length && lines[i].trim() !== ''; i++) {
        if (!QUOTE.test(lines[i]) && startsBlock(lines[i])) break;
        inner.push(lines[i].replace(/^ {0,3}> ?/, ''));
      }
      out += `<blockquote>${blockHtml(inner, quotes + 1)}</blockquote>`;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && TABLE_SEP.test(lines[i + 1])) {
      const rows = [splitRow(line)];
      const marks = splitRow(lines[i + 1]);
      for (i += 2; i < lines.length && lines[i].trim() !== '' && lines[i].includes('|'); i++) rows.push(splitRow(lines[i]));
      out += tableHtml(rows, marks);
      continue;
    }
    if (ITEM.test(line)) {
      const r = listHtml(lines, i);
      out += r.html;
      i = r.next;
      continue;
    }
    // Paragraph, or a setext heading when an underline follows its first line.
    const para = [line];
    i++;
    const setext = i < lines.length ? /^ {0,3}(=+|-+) *$/.exec(lines[i]) : null;
    if (setext) {
      const n = setext[1][0] === '=' ? 1 : 2;
      out += `<h${n}>${inlineToHtml(line.trim())}</h${n}>`;
      i++;
      continue;
    }
    for (; i < lines.length && lines[i].trim() !== '' && !startsBlock(lines[i]); i++) para.push(lines[i]);
    out += `<p>${inlineToHtml(para.map((l, k) => (k < para.length - 1 ? l.replace(/^ +/, '') : l.trim())).join('\n'))}</p>`;
  }
  return out;
}
