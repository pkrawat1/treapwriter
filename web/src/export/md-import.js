// Markdown (CommonMark plus the GFM tables, task lists and strikethrough the
// exporter writes) to an HTML string. The HTML then goes through the
// clipboard parser, which is the single place that decides what may enter the
// document, so this file can stay a plain converter: every tag it emits is
// re-read by htmlToIR and anything outside its allowlist is dropped there.
//
// Out of scope: reference-style links, nested blocks inside list items
// (their lines read as part of the item's text), HTML blocks.

const esc = (s) => s.replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Code shows an entity as it is written.
const escCode = (s) => esc(s.replace(/&/g, '&amp;'));
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|$)/;
const COMMENT = /^ *<!--.*?--> *$/;
const TABLE_SEP = /^ *\|? *:?-+:?(?: *\| *:?-+:?)* *\|? *$/;

const ALLOWED_TAGS = /<\/?(?:u|sub|sup|br|kbd|mark|ins|strong|em|b|i|s|del)\s*\/?>/gi;

const SPACE = /\s/;
const PUNCTUATION = /[\p{P}\p{S}]/u;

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

// Inline markup. Code spans, escapes, links and raw tags are lifted out into
// placeholders first so the emphasis rules cannot reach into them.
export function inlineToHtml(src) {
  const stash = [];
  const hold = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  // A NUL in the file would read as a placeholder.
  let s = src.replace(/\u0000/g, '\ufffd');
  // In one pass, since an escaped backtick opens no code span and a backslash
  // inside one is itself.
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|<>~&])|(?<!(?<!\\)`)(`+)(?!`)([\s\S]*?[^`])\2(?!`)/g, (m, c, _t, code) => (
    hold(c ? esc(c) : `<code>${escCode(code.replace(/^ (.*) $/s, '$1'))}</code>`)
  ));
  s = s.replace(/<img\b[^>]*>/gi, (m) => hold(m));
  s = s.replace(ALLOWED_TAGS, (m) => hold(m.toLowerCase()));
  s = s.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, (m, url) => hold(`<a href="${escAttr(url)}">${esc(url)}</a>`));
  s = esc(s);
  s = s.replace(/ {2,}\n|\\\n/g, () => hold('<br>'));
  s = s.replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (m, alt, url) => hold(`<img src="${escAttr(url)}" alt="${escAttr(alt)}">`));
  s = s.replace(/\[([^\]]+)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)/g, (m, text, url) => `${hold(`<a href="${escAttr(decodeURIComponentSafe(url))}">`)}${text}${hold('</a>')}`);
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+?)(?=[.,;:!?)]*(?:\s|$))/g, (m, pre, url) => `${pre}${hold(`<a href="${escAttr(url)}">${url}</a>`)}`);
  s = emphasisToHtml(s, (at) => stash[parseInt(s.slice(at + 1), 10)] === '<br>');
  s = s.replace(/~~(?=\S)([\s\S]+?)(?<=\S)~~/g, '<s>$1</s>');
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

// `marks` are the cells of the row of dashes, whose colons align a column.
function tableHtml(rows, marks) {
  const cols = Math.max(...rows.map((r) => r.length));
  const align = marks.map((m) => (/^:.*:$/.test(m) ? 'center' : /:$/.test(m) ? 'right' : ''));
  const rowHtml = (row, tag) => {
    let out = '<tr>';
    for (let c = 0; c < cols; c++) {
      const style = align[c] ? ` style="text-align:${align[c]}"` : '';
      out += `<${tag}${style}>${inlineToHtml((row[c] ?? '').replace(/<br\s*\/?>/gi, '  \n'))}</${tag}>`;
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
      const next = lines.slice(i + 1).find((l) => l.trim() !== '');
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

function startsBlock(line) {
  return FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) || ITEM.test(line) || COMMENT.test(line);
}

export function markdownToHtml(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  return blockHtml(lines);
}

function blockHtml(lines) {
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '' || COMMENT.test(line)) {
      i++;
      continue;
    }
    let m = FENCE.exec(line);
    if (m) {
      const [, fence, lang] = m;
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
    m = HEADING.exec(line);
    if (m) {
      out += `<h${m[1].length}>${inlineToHtml(m[2] ?? '')}</h${m[1].length}>`;
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner = [];
      for (; i < lines.length && lines[i].trim() !== ''; i++) {
        if (!QUOTE.test(lines[i]) && startsBlock(lines[i])) break;
        inner.push(lines[i].replace(/^ {0,3}> ?/, ''));
      }
      out += `<blockquote>${blockHtml(inner)}</blockquote>`;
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
