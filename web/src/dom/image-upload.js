// Images on their way to the storage of a host whose plugin has uploadImage.
// Each gets a placeholder in the document at once: an image whose address is
// `tpw-upload:<id>`, which no browser loads. When the upload ends the address
// is swapped for the real one, and when it fails the placeholder goes. Neither
// is an edit of the user's, so one undo takes the image out whether or not it
// has arrived.
//
// Peers have the placeholder too, and only the view that is uploading can swap
// it. That view takes its placeholders out when it goes, but a page can crash
// or lose its connection. So it says from time to time that it is still at it,
// with a count behind the id (`tpw-upload:<id>_<n>`), and a placeholder that
// says nothing for `LEASE` is taken out by whoever has the document open. The
// time runs from when a view first saw the address, so no two clocks have to
// agree, and only while that view can hear its peers.
//
// The uploading view may only have lost its connection, and have the image by
// the time it is back. Whoever takes a placeholder out for its silence writes
// `_lost` behind the id first. The uploading view tells by that from a peer who
// deleted the image, and puts it back.
import { setKindAndAttrs } from '../clipboard-paste.js';
import { placeImageFiles, fileOfDataUrl, imageAddress } from '../clipboard-transfer.js';
import { UPLOAD_SCHEME as SCHEME, parseImageText, safeImageUrl } from '../clipboard-ir.js';
import { internals } from './commands.js';
import { PARAGRAPH } from './model.js';
import { addHook } from './view-hooks.js';

const SCAN = 512;
const RENEW = 60_000;
// Browsers let a page nobody looks at run its timers once a minute.
const LEASE = 5 * RENEW;
// A page that slept has missed what its peers said meanwhile, so the time is
// counted in steps that each count once, however late they come.
const STEPS = 20;
const PLACEHOLDER = new RegExp(`${SCHEME}([a-z0-9]+)(?:_(\\d+|lost))?`, 'g');
const LOST = '_lost';
// How long the answer to a link may take before the page counts as staying.
const STAYS = 5000;
const endOf = (row) => row.start + row.len;
const holds = (text, id) => [...text.matchAll(PLACEHOLDER)].find((m) => m[1] === id);
// For a placeholder that no paste of this view's put in.
const ALONE = () => ({ from: 0, head: true, tail: false, blocks: 1 });

// `ir` with the address `srcOf(image)` gives for each image in it.
function mapImages(ir, srcOf) {
  return ir.map((b) => {
    if (b.table) {
      return { ...b, table: { ...b.table, rows: b.table.rows.map((row) => row.map((c) => ({ ...c, blocks: mapImages(c.blocks, srcOf) }))) } };
    }
    return b.image ? { ...b, image: { ...b.image, src: srcOf(b.image) } } : b;
  });
}

export class ImageUploads {
  constructor(view) {
    this.view = view;
    this.renewMs = RENEW;
    this.leaseMs = LEASE;
    // Uploads under way, by id.
    this.pending = new Map();
    // Uploads that ended. An undo, a redo or a paste can bring a placeholder
    // back, and so can a peer who had moved or deleted the image before the
    // address reached them. By id.
    this.ended = new Map();
    // Peers' placeholders, by address: how long each has said nothing, and
    // where it was.
    this.others = new Map();
    // What came of those that were swapped, by id: a copy can still be on
    // the clipboard when the view that uploaded it has gone.
    this.arrived = new Map();
    this.connected = true;
    // Images to put back, by job: what each was and where.
    this._back = new Map();
  }

  // Called once the view is up. The document may have placeholders already.
  begin() {
    this._seen = this.view.editor.touchedSince(0)[0];
    addHook(this.view, 'onChange', () => this._watch());
    const leave = (e) => {
      // A page the browser keeps for the Back button goes on where it was.
      if (!e.persisted) this.giveUp();
    };
    const win = this.view.doc.defaultView;
    const on = (type, fn, opts) => {
      win.addEventListener(type, fn, opts);
      this.view._listeners.push([win, type, fn, opts]);
    };
    on('pagehide', leave);
    // Firefox has closed the page's sockets by then. Before that the page can
    // still stay, for the user or because the link was to a download.
    if ('mozInnerScreenX' in win) {
      on('beforeunload', () => this._mayLeave());
      for (const type of ['pageshow', 'pointerdown', 'keydown']) on(type, () => this._stay(), true);
    }
    this._lookSoon();
  }

  // The view goes, and its uploads with it: whoever else has the document
  // would wait for them.
  giveUp() {
    clearTimeout(this._staying);
    this._left = null;
    const jobs = [...this.pending.values()];
    this.pending.clear();
    clearInterval(this._renewing);
    clearInterval(this._counting);
    this._renewing = this._counting = 0;
    if (!jobs.length) return;
    const { view } = this;
    view.applyUntracked((editor) => {
      for (const job of jobs) {
        job.url = null;
        this.ended.set(job.id, job);
        for (let leaf = this._find(job); leaf; leaf = this._find(job)) {
          this._fill(editor, job, leaf);
          job.paste = ALONE();
        }
      }
    });
  }

  // Takes the images out for the peers, and has them back if the page is still
  // there in a while. The uploads go on meanwhile.
  _mayLeave() {
    const { view, pending } = this;
    if (this._left || !pending.size || view._destroyed) return;
    this._left = new Map();
    for (const job of pending.values()) {
      const leaf = this._find(job);
      if (leaf) this._left.set(job, this._place(leaf));
    }
    view.applyUntracked((editor) => {
      for (const job of this._left.keys()) {
        for (let leaf = this._find(job); leaf; leaf = this._find(job)) {
          this._fill(editor, job, leaf);
          job.paste = ALONE();
        }
      }
    });
    this._staying = setTimeout(() => this._stay(), STAYS);
  }

  _stay() {
    const left = this._left;
    if (!left) return;
    clearTimeout(this._staying);
    this._left = null;
    this._putBack(left);
  }

  // The host's uploader, or null when images go into the document whole.
  uploader() {
    const plugin = this.view._plugins.find((p) => typeof p.uploadImage === 'function');
    return plugin ? (file) => plugin.uploadImage(file) : null;
  }

  // Image files as placeholder blocks, and the uploads to start once those
  // are in the document.
  place(files, { alt } = {}) {
    const jobs = [];
    const { ir, rejected } = placeImageFiles(files, (file) => this._job(jobs, file), { alt });
    return { ir, rejected, jobs };
  }

  // IR with every image it holds as a data: URL turned into a placeholder:
  // Word and Google Docs put their pictures into the HTML that way.
  takeOver(ir) {
    const jobs = [];
    const placed = mapImages(ir, (image) => {
      const file = /^data:/i.test(image.src) ? fileOfDataUrl(image.src, image.alt) : null;
      return file ? this._job(jobs, file) : image.src;
    });
    return { ir: placed, jobs };
  }

  // IR copied while an upload was under way, with the address it has now.
  known(ir) {
    return mapImages(ir, ({ src }) => {
      const id = src.startsWith(SCHEME) && holds(src, src.slice(SCHEME.length).split('_')[0])?.[1];
      return (id && (this.ended.get(id)?.url ?? this.arrived.get(id))) || src;
    });
  }

  _job(jobs, file) {
    const id = crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), '');
    jobs.push({ file, id });
    return SCHEME + id;
  }

  // The shape of a paste of `ir` over [from, to), for _remove. Taken before
  // the paste.
  around(from, to, ir) {
    const { index } = this.view;
    if (from > to) [from, to] = [to, from];
    const a = index.leafAt(from);
    const b = index.leafAt(to);
    // Whether text of the block it goes into stays in front and behind.
    const head = Boolean(a) && from > a.start;
    const tail = Boolean(b) && to < endOf(b);
    return { from, head, tail, blocks: ir.length + head + tail };
  }

  start(jobs, paste) {
    const { view } = this;
    const upload = this.uploader();
    const seq = view.editor.changeSeq();
    for (const job of jobs) {
      const hit = this._scan((text) => holds(text, job.id));
      // A place that takes no image, such as a cell of the mock, has its name.
      if (!hit) continue;
      Object.assign(job, { seq, pos: hit.leaf.start + hit.found.index, paste });
      this.pending.set(job.id, job);
      new Promise((resolve) => resolve(upload(job.file)))
        .then((url) => {
          job.url = imageAddress(url, view.doc.baseURI);
          if (!job.url) throw new Error('uploadImage gave no address an image can have');
        })
        .catch((error) => this._failed(job, error))
        .then(() => this._settle(job));
    }
    if (this.pending.size && !this._renewing) this._renewing = setInterval(() => this._renew(), this.renewMs);
  }

  _failed(job, error) {
    job.url = null;
    console.error('Image upload failed', error);
    if (this.view._destroyed) return;
    this.view.root.dispatchEvent(new CustomEvent('tpw-upload-failed', { bubbles: true, detail: { name: job.file.name, error } }));
  }

  _settle(job) {
    const { view } = this;
    // Given up already.
    if (view._destroyed || !this.pending.has(job.id)) return;
    this._stay();
    this.pending.delete(job.id);
    if (!this.pending.size) {
      clearInterval(this._renewing);
      this._renewing = 0;
    }
    this.ended.set(job.id, job);
    job.file = null;
    const leaf = this._find(job);
    if (leaf) view.applyUntracked((editor) => this._fill(editor, job, leaf));
    // Any other copy is not the paste's.
    job.paste = ALONE();
    this._look();
  }

  _fill(editor, job, leaf) {
    const hit = holds(leaf.text, job.id);
    const at = leaf.start + hit.index;
    if (!job.url || leaf.text.slice(hit.index - 2, hit.index) !== '](') {
      if (!job.lost) return this._remove(job, leaf, hit);
      editor.applyEdit(at, at + hit[0].length, SCHEME + job.id + LOST, this.view.authorId(), Date.now(), -1);
      const now = this.view.index.leafAt(at);
      return this._remove(job, now, holds(now.text, job.id));
    }
    editor.applyEdit(at, at + hit[0].length, job.url, this.view.authorId(), Date.now(), -1);
  }

  // Counts every placeholder of this view's one up.
  _renew() {
    const { view, pending } = this;
    if (view._destroyed || !this.connected) return;
    const due = new Set(pending.keys());
    const edits = [];
    this._each((leaf, m) => {
      if (due.has(m[1])) edits.push([leaf.start + m.index, leaf.start + m.index + m[0].length, `${SCHEME}${m[1]}_${(Number(m[2]) || 0) + 1}`]);
    });
    if (!edits.length) return;
    view.applyUntracked((editor) => {
      for (const [from, to, text] of edits.reverse()) editor.applyEdit(from, to, text, view.authorId(), Date.now(), -1);
    });
  }

  // Looks at a change for a placeholder it brought, or an address it brought
  // to a peer's.
  _watch() {
    const { editor } = this.view;
    const [seq, from, , len] = editor.touchedSince(this._seen);
    this._seen = seq;
    if (this.others.size || from === undefined || editor.text(from, from + len).includes(SCHEME)) this._lookSoon();
  }

  _lookSoon() {
    if (this._due) return;
    this._due = true;
    setTimeout(() => {
      this._due = false;
      if (!this.view._destroyed) this._look();
    });
  }

  _look() {
    const { view, ended, pending, others } = this;
    const { editor } = view;
    // A swapped address tells what the peer's copies are.
    for (const [address, { id, pos, seq }] of others) {
      const at = editor.mapPositions([pos], seq);
      const text = at && view.index.leafAt(at[0])?.text;
      const url = text && !text.includes(address) && safeImageUrl(parseImageText(text)?.src);
      if (url) this.arrived.set(id, url);
    }
    const seq = editor.changeSeq();
    const left = new Set();
    let back = false;
    this._each((leaf, m) => {
      const [address, id] = m;
      if (ended.has(id)) back = true;
      else if (!pending.has(id)) {
        left.add(address);
        others.set(address, { steps: 0, ...others.get(address), id, pos: leaf.start + m.index, seq });
      }
    });
    for (const address of [...others.keys()]) if (!left.has(address)) others.delete(address);
    if (others.size && !this._counting) this._counting = setInterval(() => this._count(), this.leaseMs / STEPS);
    if (!others.size && this._counting) {
      clearInterval(this._counting);
      this._counting = 0;
    }
    if (back) this._fillAll((id) => ended.get(id));
  }

  // Called before a peer's `batch` goes in. Images of this view's that it
  // takes out for their silence come back once it is in.
  hear(batch) {
    // The mock's steps have a shape of their own.
    const put = (batch.changes ?? []).flatMap((c) => c.replace?.sections.map((s) => s.replace?.insert) ?? c.ins);
    for (const text of put) {
      if (!text?.includes(LOST)) continue;
      for (const [address, id] of text.matchAll(PLACEHOLDER)) {
        const job = this.pending.get(id) ?? this.ended.get(id);
        if (!address.endsWith(LOST) || !job || job.url === null || this._back.has(job)) continue;
        const leaf = this._leafOf(job);
        if (!leaf) continue;
        if (!this._back.size) {
          setTimeout(() => {
            const back = this._back;
            this._back = new Map();
            this._putBack(back);
          });
        }
        this._back.set(job, this._place(leaf));
      }
    }
  }

  // What `leaf` is and where, for _putBack.
  _place({ text, attrs, start }) {
    return { text, attrs, pos: start, seq: this.view.editor.changeSeq() };
  }

  // The leaf that has the image of `job`, arrived or not.
  _leafOf(job) {
    return this._find(job) ?? (job.url && this._scan((text) => text.includes(job.url), job.url)?.leaf) ?? null;
  }

  _putBack(back) {
    const { view } = this;
    if (view._destroyed) return;
    view.applyUntracked((editor, ctx) => {
      for (const [job, { text, attrs, pos, seq }] of back) {
        if (this._leafOf(job)) continue;
        const at = editor.mapPositions([pos], seq);
        const row = at && view.index.leafAt(at[0]);
        if (!row) continue;
        let start = row.start;
        if (row.len && at[0] <= row.start) internals.replace(ctx, start, start, '\n', 0);
        else if (row.len) start = internals.replace(ctx, endOf(row), endOf(row), '\n', 0);
        editor.applyEdit(start, start, text, view.authorId(), Date.now(), -1);
        setKindAndAttrs(ctx, start, PARAGRAPH, attrs);
        Object.assign(job, { pos: start, seq: editor.changeSeq(), paste: ALONE() });
      }
    });
  }

  // One step more in which the peers' placeholders said nothing.
  _count() {
    const { view, others } = this;
    if (view._destroyed || !this.connected || view.readOnly) return;
    const lost = new Set();
    for (const [address, other] of others) if (++other.steps >= STEPS) lost.add(address);
    if (!lost.size) return;
    this._fillAll((id, address) => (lost.has(address) ? { id, url: null, paste: ALONE(), lost: true } : null));
    this._look();
  }

  // Swaps or takes out every placeholder that `jobOf` gives a job for.
  _fillAll(jobOf) {
    const { view } = this;
    const next = () => this._scan((text) => {
      for (const m of text.matchAll(PLACEHOLDER)) {
        const job = jobOf(m[1], m[0]);
        if (job) return job;
      }
      return null;
    });
    let hit = next();
    if (!hit) return;
    view.applyUntracked((editor) => {
      for (; hit; hit = next()) this._fill(editor, hit.found, hit.leaf);
    });
  }

  // The leaf that has the placeholder, or null.
  _find(job) {
    const { editor, index } = this.view;
    const at = editor.mapPositions([job.pos], job.seq);
    const leaf = at && index.leafAt(at[0]);
    // Moved or cut and pasted elsewhere, or so long ago that the editor no
    // longer knows what happened since.
    if (leaf && holds(leaf.text, job.id)) return leaf;
    return this._scan((text) => holds(text, job.id))?.leaf ?? null;
  }

  // The first leaf whose text `find` finds something in, and what it found.
  _scan(find, having) {
    for (const leaf of this._leaves(having)) {
      const found = find(leaf.text);
      if (found) return { leaf, found };
    }
    return null;
  }

  _each(fn) {
    for (const leaf of this._leaves()) for (const m of leaf.text.matchAll(PLACEHOLDER)) fn(leaf, m);
  }

  // The leaves with `having` in their text, which every placeholder has.
  *_leaves(having = SCHEME) {
    const { editor, index } = this.view;
    // Most documents have none, and are not read block by block to find out.
    if (!editor.text(0, editor.len()).includes(having)) return;
    const count = editor.blockCount();
    for (let lo = 0; lo < count; lo += SCAN) {
      for (const leaf of index.rowsBetween(lo, Math.min(count, lo + SCAN))) if (leaf.leaf && leaf.text.includes(having)) yield leaf;
    }
  }

  // Takes a placeholder out with the block boundary the paste made for it and
  // no other: the undo entry of the paste still has the rest of what the paste
  // put in, and a boundary taken from around it would be missed there.
  _remove({ seq, paste }, leaf, hit) {
    const { editor, index } = this.view;
    const author = this.view.authorId();
    const now = () => Date.now();
    const beside = (row) => (row && index.cellOf(row) === index.cellOf(leaf) ? row : null);
    const prev = beside(index.prevLeaf(leaf));
    const next = beside(index.nextLeaf(leaf));
    const cut = (from, to) => editor.applyEdit(from, to, '', author, now(), -1);
    const blocks = paste.blocks--;
    const first = !paste.head && editor.mapPositions([paste.from], seq, -1)?.[0] === leaf.start;
    if (!leaf.atom) {
      // Someone typed into its text: only the address is ours.
      const at = leaf.start + hit.index;
      cut(at, at + hit[0].length);
    } else if (!first && prev) {
      // Between the halves of a line it split, the line closes again.
      const rejoin = paste.head && paste.tail && blocks === 3 && next && !next.atom && !prev.atom;
      cut(endOf(prev), rejoin ? next.start : endOf(leaf));
    } else if (next && (!first || blocks > 1)) {
      cut(leaf.start, next.start);
      setKindAndAttrs({ editor, author, now }, leaf.start, next.kind, next.attrs);
    } else {
      cut(leaf.start, endOf(leaf));
      setKindAndAttrs({ editor, author, now }, leaf.start, PARAGRAPH, null);
    }
  }
}
