// Versions of a document: what one is, and when one is made. No DOM here; the
// panel and the view of an old one are in dom/versions-ui.js.
//
// How they are kept. The host owns the storage, a small object it gives:
//
//   list()           [{ id, time, name, kind, people, hash }], in any order
//   load(id)         the `content` that was saved under it
//   save(version)    { time, name, kind, people, hash, content } -> its id
//   rename(id, name)
//
// All of them may return promises, be slow or fail. `content` is JSON text
// that holds the whole document and its comment threads, so each version
// stands alone: no other one has to be there, nor the changes between them,
// which the server forgets and which would tie a version to the release that
// wrote it. Nothing about versions is in the document or its undo history.
//
// Of several people in one document whoever changed it last makes the version
// after the pause. The others wait longer, each for another time, in case that
// one has left, and everybody looks at the list first: a document that hashes
// like the newest version there is not saved again. A store can close the gap
// that leaves, two saves at the same moment, by the same test; MemoryVersions
// does. The panel shows only one of two such versions in a row.

const FORMAT = 1;
const NAME_MAX = 200;
const PART_UNITS = 20000;
const SLICE_MS = 6;
const KINDS = new Set(['auto', 'named', 'file', 'restore']);

export class VersionError extends Error {
  // `why` is 'damaged', or 'newer' for one that a later release wrote.
  constructor(why, cause) {
    super(`treapwriter: version is ${why}`, { cause });
    this.why = why;
  }
}

// cyrb53 over the units of `text`, in parts: h = hashPart(h, text).
export const hashStart = () => [0xdeadbeef, 0x41c6ce57];
export function hashPart([a, b], text) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  return [a, b];
}
export function hashEnd([a, b]) {
  const x = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  const y = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & y) + (x >>> 0)).toString(36);
}

// The next moment with nothing else to do. A browser that is busy, or a tab
// nobody looks at, gets to it all the same.
const pause = () => new Promise((done) => {
  if (globalThis.requestIdleCallback) requestIdleCallback(done, { timeout: 200 });
  else setTimeout(done, 0);
});

// Writes `copy` (see copyOut) with the threads that go with it. The document
// can change meanwhile.
export async function writeVersion(copy, threads) {
  const parts = [];
  let hash = hashStart();
  try {
    for (let done = false; !done;) {
      await pause();
      const until = performance.now() + SLICE_MS;
      do {
        const part = copy.next(PART_UNITS);
        done = !part;
        if (done) break;
        hash = hashPart(hash, parts.length ? `,${part}` : part);
        parts.push(part);
      } while (performance.now() < until);
    }
  } finally {
    copy.free();
  }
  return { hash: hashEnd(hash), content: `{"v":${FORMAT},"doc":{"v":1,"blocks":[${parts.join()}]},"threads":${JSON.stringify(threads)}}` };
}

// { doc, threads } of a version's `content`, its text or the object. Neither is
// known to be good: `openVersion` tries the document.
export function readVersion(content) {
  let data = content;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch (err) {
      throw new VersionError('damaged', err);
    }
  }
  if (data?.v > FORMAT || data?.doc?.v > 1) throw new VersionError('newer');
  if (data?.v !== FORMAT || !Array.isArray(data.doc?.blocks) || !data.doc.blocks.length) throw new VersionError('damaged');
  return { doc: data.doc, threads: Array.isArray(data.threads) ? data.threads : [] };
}

// An editor of its own with the document of a version in it.
export function openVersion(TpwEditor, { doc }) {
  const editor = new TpwEditor();
  try {
    editor.fromJSON(doc);
  } catch (err) {
    editor.free?.();
    throw new VersionError('damaged', err);
  }
  editor.setAlone?.(true);
  return editor;
}

const clip = (text) => (typeof text === 'string' ? text.replace(/\p{Cc}/gu, ' ').trim().slice(0, NAME_MAX) : '');

// What `list()` gave, newest first, without what is no version.
export function cleanList(list) {
  const out = [];
  for (const v of Array.isArray(list) ? list : []) {
    if (!v || !['string', 'number'].includes(typeof v.id)) continue;
    const time = new Date(v.time).getTime();
    if (!Number.isFinite(time)) continue;
    const people = [];
    for (const p of Array.isArray(v.people) ? v.people : []) if (Number.isInteger(p?.id)) people.push({ id: p.id, name: clip(p.name) });
    out.push({ id: v.id, time, name: clip(v.name), kind: KINDS.has(v.kind) ? v.kind : 'auto', people, hash: typeof v.hash === 'string' ? v.hash : '' });
  }
  return out.sort((a, b) => b.time - a.time);
}

// Keeps versions for as long as the page is open. The oldest without a name go
// first once there are more than `max` or they hold more than `units` of text.
export class MemoryVersions {
  constructor({ max = 300, units = 2e8 } = {}) {
    this.max = max;
    this.units = units;
    this._all = []; // oldest first
    this._next = 1;
  }

  async list() {
    return this._all.map(({ content, ...rest }) => ({ ...rest }));
  }

  async load(id) {
    const found = this._all.find((v) => v.id === id);
    if (!found) throw new Error('treapwriter: no such version');
    return found.content;
  }

  async save(version) {
    const last = this._all.at(-1);
    if (!version.name && last && last.hash === version.hash) return last.id;
    const id = String(this._next++);
    this._all.push({ ...version, id });
    let units = this._all.reduce((n, v) => n + v.content.length, 0);
    while (this._all.length > this.max || units > this.units) {
      const at = this._all.findIndex((v) => !v.name && v.id !== id);
      if (at < 0) break;
      units -= this._all.splice(at, 1)[0].content.length;
    }
    return id;
  }

  async rename(id, name) {
    const found = this._all.find((v) => v.id === id);
    if (!found) throw new Error('treapwriter: no such version');
    found.name = name;
  }
}

// Whether there is anything in it that somebody could miss.
export function isBlank(editor) {
  return editor.blockCount() <= 1 && !(editor.blocks(0, 1)[0]?.text ?? '');
}

// Times in milliseconds. `pause` without a change ends a stretch of editing;
// one longer than `stretch` ends at the first `breath`. `turn` is how much
// longer those wait who did not make the last change, and up to twice that.
// `limit` is when a call of the store counts as failed.
const TIMES = { pause: 60000, stretch: 600000, breath: 3000, turn: 15000, first: 1500, limit: 60000 };

// Makes the versions of one document at a time.
export class VersionKeeper {
  // `nameOf(id)` says who an author is, or null.
  constructor(store, { nameOf = () => null, times = {} } = {}) {
    this.store = store;
    this.nameOf = nameOf;
    this.times = { ...TIMES, ...times };
    this.view = null;
    this.list = null; // null until the store has said
    this._failed = new Set();
    this._heard = new Set();
    this._timer = 0;
    this._saving = Promise.resolve();
    this._start = null; // a copy of the document as it was opened
    this.waits = false; // see attach()
    this.untouched = false; // whether nobody has edited the document since it was loaded over another
    this._tries = 0;
    this._clean();
  }

  // The call that failed last time it was made, or null: 'list', without which
  // there is nothing to show, before 'save' and 'rename'.
  get failed() {
    return this._failed.has('list') ? 'list' : [...this._failed][0] ?? null;
  }

  // Calls `fn` when `list` or `failed` changed.
  onChange(fn) {
    this._heard.add(fn);
    return () => this._heard.delete(fn);
  }

  _tell() {
    for (const fn of [...this._heard]) fn();
  }

  _clean() {
    this._people = new Set();
    this._since = 0;
    this._last = 0;
    this._mine = false;
    this._share = 1 + Math.random();
  }

  // `threads()` gives the comment threads to keep with the text. With `later`
  // the store came to a document that was open, and the host may be about to
  // open the one the store is for. So the store gets nothing before an edit
  // shows which of the two it is.
  attach(view, threads = () => [], { later = false } = {}) {
    this.detach();
    this.view = view;
    this.threads = threads;
    this.waits = later;
    if (!later) this._openSoon();
    // It may be in no version yet, as when somebody left before the pause, and
    // the first change, which can come at once, would take it away.
    const { editor } = view;
    this._start = view.locked || isBlank(editor) ? null : { copy: this._copy(), time: Date.now() };
  }

  // With `keep` what is not in a version yet goes into one.
  detach({ keep = false } = {}) {
    if (keep && this._mine) this.keep({ kind: 'auto' }).catch(() => {});
    clearTimeout(this._first);
    this._start?.copy?.free();
    this._start = null;
    clearTimeout(this._timer);
    this._timer = 0;
    this.view = null;
  }

  // Another document is in the place of the one before it.
  loaded(author) {
    if (this.waits) {
      this._start?.copy?.free();
      this._start = null;
    }
    this.changed(author, true);
    this.untouched = true;
  }

  _openSoon() {
    this._first = setTimeout(() => this._opened(), this.times.first * (1 + Math.random()));
  }

  _opened() {
    const start = this._start;
    this._start = null;
    if (start?.copy) this._write(start.copy, { ...start, kind: 'auto', name: '', people: [] }).catch(() => {});
  }

  // Null while the document waits for a peer to mend it.
  _copy() {
    try {
      return this.view.editor.copyOut();
    } catch {
      return null;
    }
  }

  // To be told of every change: `author` made it, on this page if `mine`.
  changed(author, mine) {
    const now = Date.now();
    if (this.waits) {
      this.waits = false;
      this._openSoon();
    }
    this.untouched = false;
    this._since ||= now;
    this._last = now;
    this._mine = mine;
    if (author) this._people.add(author);
    this._timer ||= setTimeout(() => this._look(), this.times.breath);
  }

  _look() {
    this._timer = 0;
    const { view, times } = this;
    if (!view || view._destroyed || !this._since) return;
    const now = Date.now();
    const long = now - this._since >= times.stretch;
    const need = (long ? times.breath : times.pause * 2 ** this._tries) + (this._mine ? 0 : times.turn * this._share);
    // A server that is not heard of may still refuse or move what was written
    // here, so nobody else has this document.
    const ahead = view.editor.collabVersion() > 0 && view.editor.collabPendingCount() > 0;
    const rest = need - (now - this._last);
    if (rest > 0 || ahead || view.composing) {
      const next = long ? rest : Math.min(rest, this._since + times.stretch - now);
      this._timer = setTimeout(() => this._look(), Math.max(next, times.breath));
      return;
    }
    if (!view.locked) this.keep({ kind: 'auto' }).catch(() => {});
  }

  // Makes a version of the document as it is now, unless the newest one is the
  // same, and returns its id. The copy is taken before this returns.
  keep({ kind = 'auto', name = '' } = {}) {
    const copy = this._copy();
    if (!copy) return Promise.reject(new Error('treapwriter: the document is not whole at the moment'));
    // What it was when it was opened is older.
    if (this._start) {
      clearTimeout(this._first);
      this._opened();
    }
    const time = Date.now();
    const was = { people: this._people, mine: this._mine };
    this._clean();
    const people = [...was.people].map((id) => ({ id, name: this.nameOf(id) ?? '' }));
    const saved = this._write(copy, { time, kind, name: clip(name), people });
    saved.then(() => {
      this._tries = 0;
    }, () => {
      if (kind !== 'auto' || !this.view) return;
      this._tries = Math.min(this._tries + 1, 4);
      for (const id of was.people) this._people.add(id);
      this._since ||= time;
      this._last ||= time;
      this._mine ||= was.mine;
      this._timer ||= setTimeout(() => this._look(), this.times.breath);
    });
    return saved;
  }

  _write(copy, { time, kind, name, people }) {
    const threads = this.threads();
    const saved = this._saving.then(async () => {
      const { hash, content } = await writeVersion(copy, threads);
      const list = await this.refresh();
      // Looked at in vain, it is still better to have one too many.
      const [newest] = list ?? [];
      if (newest?.hash === hash && (!name || !newest.name)) {
        if (name) await this.rename(newest.id, name);
        return newest.id;
      }
      const id = await this._ask('save', { time, name, kind, people, hash, content });
      await this.refresh();
      return id;
    });
    // One after the other, and a failed one does not stop the next.
    this._saving = saved.catch(() => {});
    return saved;
  }

  // Asks the store for its list. Null when it does not say.
  async refresh() {
    try {
      this.list = cleanList(await this._ask('list'));
    } catch {
      return null;
    }
    this._tell();
    return this.list;
  }

  load(id) {
    return this._ask('load', id);
  }

  async rename(id, name) {
    await this._ask('rename', id, clip(name));
    await this.refresh();
  }

  async _ask(what, ...args) {
    let timer;
    try {
      const late = new Promise((_, fail) => {
        timer = setTimeout(() => fail(new Error(`treapwriter: the version store did not answer ${what}()`)), this.times.limit);
      });
      const said = await Promise.race([Promise.resolve(this.store[what](...args)), late]);
      if (this._failed.delete(what)) this._tell();
      return said;
    } catch (err) {
      // `load` has somebody waiting who is told.
      if (what !== 'load') {
        console.warn('treapwriter: versions:', err);
        this._failed.add(what);
        this._tell();
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
