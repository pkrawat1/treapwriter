// Comments in a .docx, both ways. Word spreads one comment over five places:
// the range it covers in the document, its text and author in comments.xml,
// what it answers and whether it is resolved in commentsExtended.xml, and,
// by way of commentsIds.xml, its time in commentsExtensible.xml. The last
// three name a comment by the w14:paraId of its last paragraph. A reply is a
// comment of its own over the same range.
import { TEXT_MAX, newThreadId } from '../dom/comments-core.js';
import { child, children, descendants } from './docx-xml.js';

const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml';
const CID = 'http://schemas.microsoft.com/office/word/2016/wordml/cid';
const CEX = 'http://schemas.microsoft.com/office/word/2018/wordml/cex';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const REL = 'http://schemas.microsoft.com/office';

// What each part is called, and the relationship and content type it needs.
export const COMMENT_PARTS = [
  ['comments', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'],
  ['commentsExtended', `${REL}/2011/relationships/commentsExtended`],
  ['commentsIds', `${REL}/2016/09/relationships/commentsIds`],
  ['commentsExtensible', `${REL}/2018/08/relationships/commentsExtensible`],
];

const REFERENCE = '<w:rPr><w:rStyle w:val="CommentReference"/></w:rPr>';

export const utc = (time) => new Date(time).toISOString().replace(/\.\d+Z$/, 'Z');

// Word writes the time on the author's clock and still ends it in a Z.
export const onTheClock = (time) => utc(time - new Date(time).getTimezoneOffset() * 60000);

const initials = (name) => name.split(/\s+/).map((word) => [...word][0] ?? '').join('').slice(0, 9).toUpperCase();

// The comments of one document while it is written. `threadOf(id)` returns
// the thread of a CommentStore (dom/comments-core.js), or null for an anchor
// that shows nothing.
export class CommentWriter {
  constructor(threadOf, { escape, decl }) {
    this.threadOf = threadOf;
    this.escape = escape;
    this.decl = decl;
    this.threads = new Map(); // id -> { thread, first, count }, null for none
    this.count = 0;
    this.partNumber = 0;
  }

  // A range cannot go from the text on into a note, so a comment stays in the
  // part it starts in.
  nextPart() {
    this.partNumber++;
  }

  _thread(id) {
    if (!this.threads.has(id)) {
      const thread = this.threadOf(id);
      const count = thread ? 1 + thread.replies.length : 0;
      this.threads.set(id, thread ? { thread, first: this.count, count, part: this.partNumber } : null);
      this.count += count;
      return [this.threads.get(id), true];
    }
    return [this.threads.get(id), false];
  }

  // `xml`, the run or runs that `ids` comment on. Where a range ends is known
  // only when the rest of the document is written, so each place it could is
  // left a mark, with a character no text in the file can have.
  around(ids, xml) {
    let start = '';
    let end = '';
    for (const id of ids) {
      const [entry, isNew] = this._thread(id);
      if (!entry || entry.part !== this.partNumber) continue;
      if (isNew) for (let k = 0; k < entry.count; k++) start += `<w:commentRangeStart w:id="${entry.first + k}"/>`;
      end += `\0${id}\0`;
    }
    return start + xml + end;
  }

  // The finished body, with each range closed after the last run it covers.
  close(body) {
    if (!this.count) return body;
    const last = new Map();
    for (const m of body.matchAll(/\0([^\0]+)\0/g)) last.set(m[1], m.index);
    return body.replace(/\0([^\0]+)\0/g, (_, id, at) => {
      if (last.get(id) !== at) return '';
      const { first, count } = this.threads.get(id);
      let x = '';
      for (let n = first; n < first + count; n++) x += `<w:commentRangeEnd w:id="${n}"/><w:r>${REFERENCE}<w:commentReference w:id="${n}"/></w:r>`;
      return x;
    });
  }

  // The parts to add to the package: [name, xml] pairs, none without comments.
  parts(ns) {
    if (!this.count) return [];
    let [comments, extended, ids, extensible] = ['', '', '', ''];
    for (const entry of this.threads.values()) {
      if (!entry) continue;
      const { thread, first } = entry;
      [thread, ...thread.replies].forEach((c, k) => {
        const n = first + k;
        const para = (0x10000000 + n).toString(16).toUpperCase();
        const durable = (0x20000000 + n).toString(16).toUpperCase();
        comments += this._comment(c, n, para);
        // Word marks the replies of a resolved comment too.
        extended += `<w15:commentEx w15:paraId="${para}"${k ? ` w15:paraIdParent="${(0x10000000 + first).toString(16).toUpperCase()}"` : ''} w15:done="${thread.resolved ? 1 : 0}"/>`;
        ids += `<w16cid:commentId w16cid:paraId="${para}" w16cid:durableId="${durable}"/>`;
        if (c.time) extensible += `<w16cex:commentExtensible w16cex:durableId="${durable}" w16cex:dateUtc="${utc(c.time)}"/>`;
      });
    }
    const root = (tag, prefix, uri, inner) => `${this.decl}<${prefix}:${tag} xmlns:mc="${MC}" xmlns:${prefix}="${uri}" mc:Ignorable="${prefix}">${inner}</${prefix}:${tag}>`;
    return [
      ['comments', `${this.decl}<w:comments ${ns} xmlns:mc="${MC}" xmlns:w14="${W14}" mc:Ignorable="w14">${comments}</w:comments>`],
      ['commentsExtended', root('commentsEx', 'w15', W15, extended)],
      ['commentsIds', root('commentsIds', 'w16cid', CID, ids)],
      ['commentsExtensible', root('commentsExtensible', 'w16cex', CEX, extensible)],
    ];
  }

  _comment({ author, text, time }, n, para) {
    const lines = text.split(/\r\n?|[\n\u2028\u2029]/);
    const name = this.escape(author.name);
    let x = `<w:comment w:id="${n}" w:author="${name}"${time ? ` w:date="${onTheClock(time)}"` : ''} w:initials="${this.escape(initials(author.name))}">`;
    lines.forEach((line, i) => {
      x += `<w:p${i === lines.length - 1 ? ` w14:paraId="${para}"` : ''}><w:pPr><w:pStyle w:val="CommentText"/></w:pPr>`;
      if (i === 0) x += `<w:r>${REFERENCE}<w:annotationRef/></w:r>`;
      if (line) x += `<w:r><w:t xml:space="preserve">${this.escape(line)}</w:t></w:r>`;
      x += '</w:p>';
    });
    return `${x}</w:comment>`;
  }
}

export const COMMENT_STYLES = '<w:style w:type="character" w:styleId="CommentReference"><w:name w:val="annotation reference"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/><w:rPr><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr></w:style>'
  + '<w:style w:type="paragraph" w:styleId="CommentText"><w:name w:val="annotation text"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>';

// --- reading

const BREAKS = { t: null, tab: '\t', br: '\n', cr: '\n', noBreakHyphen: '\u2011' };

function lineOf(node) {
  let s = '';
  for (const el of node.kids) {
    if (typeof el === 'string' || el.name === 'del' || el.name === 'moveFrom') continue;
    if (el.name === 't') s += el.kids.filter((k) => typeof k === 'string').join('');
    else if (Object.hasOwn(BREAKS, el.name)) s += BREAKS[el.name];
    else if (!['pPr', 'rPr', 'p'].includes(el.name)) s += lineOf(el);
  }
  return s;
}

// `text` in pieces a CommentStore takes whole, cut at a space where it can.
function pieces(text) {
  const out = [];
  while (text.length > TEXT_MAX) {
    const at = Math.max(text.lastIndexOf('\n', TEXT_MAX), text.lastIndexOf(' ', TEXT_MAX));
    const cut = at > TEXT_MAX / 2 ? at : TEXT_MAX - 1;
    out.push(text.slice(0, cut));
    text = text.slice(cut);
  }
  return [...out, text];
}

// The comments in the parsed parts, any but the first of which may be missing,
// as { threads, byId }: threads as a CommentStore has them, with an author's
// name for `author`, and for each w:id the thread it is part of. `onTheClock`
// says that Word wrote the file, and so what a time in it means.
export function readComments({ comments, commentsExtended, commentsIds, commentsExtensible }, { onTheClock: local = false } = {}) {
  const extra = new Map(descendants(commentsExtended, 'commentEx').map((e) => [e.attrs.paraId, e.attrs]));
  const durable = new Map(descendants(commentsIds, 'commentId').map((e) => [e.attrs.paraId, e.attrs.durableId]));
  const dates = new Map(descendants(commentsExtensible, 'commentExtensible').map((e) => [e.attrs.durableId, e.attrs.dateUtc]));
  const found = children(child(comments, 'comments'), 'comment').map((el) => {
    const paras = descendants(el, 'p');
    const para = paras.at(-1)?.attrs.paraId;
    const date = dates.get(durable.get(para)) ?? (local ? el.attrs.date?.replace(/Z$/, '') : el.attrs.date);
    return {
      id: el.attrs.id, para, author: el.attrs.author || 'Author', text: paras.map(lineOf).join('\n').trim(), time: Date.parse(date ?? '') || 0,
    };
  });
  const byPara = new Map(found.filter((c) => c.para).map((c) => [c.para, c]));
  // What each answers, down to the first. Found once, as answers to answers can
  // go on for as long as the file likes.
  const roots = new Map();
  const rootOf = (c) => {
    const seen = new Set();
    while (!seen.has(c) && !roots.has(c)) {
      seen.add(c);
      c = byPara.get(extra.get(c.para)?.paraIdParent) ?? c;
    }
    const root = roots.get(c) ?? c;
    for (const x of seen) roots.set(x, root);
    return root;
  };
  const threads = new Map();
  const byId = new Map();
  // Those that answer nothing first, as an answer can stand before them.
  for (const c of [...found].sort((a, b) => (rootOf(a) !== a) - (rootOf(b) !== b))) {
    if (!c.text) continue;
    const root = rootOf(c);
    const said = pieces(c.text).map((text) => ({ author: c.author, text, time: c.time }));
    let thread = threads.get(root);
    if (!thread) {
      const done = extra.get(root.para)?.done;
      threads.set(root, (thread = { id: newThreadId(), ...said.shift(), resolved: ['1', 'true', 'on'].includes(done), replies: [] }));
    }
    thread.replies.push(...said);
    byId.set(c.id, thread.id);
  }
  return { threads: [...threads.values()], byId };
}
