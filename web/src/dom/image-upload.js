// Images on their way to the storage of a host whose plugin has uploadImage.
// Each gets a placeholder in the document at once: an image whose address is
// `wg-upload:<id>`, which no browser loads. When the upload ends the address
// is swapped for the real one, and when it fails the placeholder goes. Neither
// is an edit of the user's, so one undo takes the image out whether or not it
// has arrived.
import { setKindAndAttrs } from '../clipboard-paste.js';
import { placeImageFiles, fileOfDataUrl, imageAddress } from '../clipboard-transfer.js';
import { PARAGRAPH } from './model.js';
import { addHook } from './view-hooks.js';

const SCHEME = 'wg-upload:';
const SCAN = 512;
const endOf = (row) => row.start + row.len;

export class ImageUploads {
  constructor(view) {
    this.view = view;
    // Uploads that ended. An undo, a redo or a paste can bring a placeholder
    // back, and so can a peer who had moved or deleted the image before the
    // address reached them. By placeholder address.
    this.ended = new Map();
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
    const walk = (blocks) => blocks.map((b) => {
      if (b.table) {
        return { ...b, table: { ...b.table, rows: b.table.rows.map((row) => row.map((c) => ({ ...c, blocks: walk(c.blocks) }))) } };
      }
      const file = b.image && /^data:/i.test(b.image.src) ? fileOfDataUrl(b.image.src, b.image.alt) : null;
      return file ? { ...b, image: { ...b.image, src: this._job(jobs, file) } } : b;
    });
    return { ir: walk(ir), jobs };
  }

  _job(jobs, file) {
    const src = SCHEME + crypto.getRandomValues(new Uint32Array(2)).reduce((s, n) => s + n.toString(36), '');
    jobs.push({ file, src });
    return src;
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
      const leaf = this._scan((text) => text.includes(job.src))?.leaf;
      // A place that takes no image, such as a cell of the mock, has its name.
      if (!leaf) continue;
      Object.assign(job, { seq, pos: leaf.start + leaf.text.indexOf(job.src), paste });
      new Promise((resolve) => resolve(upload(job.file)))
        .then((url) => {
          job.url = imageAddress(url, view.doc.baseURI);
          if (!job.url) throw new Error('uploadImage gave no address an image can have');
        })
        .catch((error) => this._failed(job, error))
        .then(() => this._settle(job));
    }
  }

  _failed(job, error) {
    job.url = null;
    console.error('Image upload failed', error);
    if (this.view._destroyed) return;
    this.view.root.dispatchEvent(new CustomEvent('wg-upload-failed', { bubbles: true, detail: { name: job.file.name, error } }));
  }

  _settle(job) {
    const { view } = this;
    if (view._destroyed) return;
    this.ended.set(job.src, job);
    job.file = null;
    if (!this._watching) {
      this._watching = true;
      this._seen = view.editor.touchedSince(0)[0];
      addHook(view, 'onChange', () => this._watch());
    }
    const leaf = this._find(job);
    if (leaf) view.applyUntracked((editor) => this._fill(editor, job, leaf));
    // Any other copy is not the paste's.
    job.paste = { from: 0, head: true, tail: false, blocks: 1 };
    this._refill();
  }

  _fill(editor, job, leaf) {
    if (!job.url || !leaf.text.includes(`](${job.src}`)) {
      this._remove(job, leaf);
      return;
    }
    const at = leaf.start + leaf.text.indexOf(job.src);
    editor.applyEdit(at, at + job.src.length, job.url, this.view.authorId(), Date.now(), -1);
  }

  // Looks at a change for a placeholder it brought back.
  _watch() {
    const { editor } = this.view;
    const [seq, from, , len] = editor.touchedSince(this._seen);
    this._seen = seq;
    if (this._due || (from !== undefined && !editor.text(from, from + len).includes(SCHEME))) return;
    this._due = true;
    setTimeout(() => {
      this._due = false;
      this._refill();
    });
  }

  _refill() {
    const { view, ended } = this;
    if (view._destroyed) return;
    const placeholders = new RegExp(`${SCHEME}\\w+`, 'g');
    const next = () => this._scan((text) => text.match(placeholders)?.find((src) => ended.has(src)));
    let hit = next();
    if (!hit) return;
    view.applyUntracked((editor) => {
      for (; hit; hit = next()) this._fill(editor, ended.get(hit.found), hit.leaf);
    });
  }

  // The leaf that has the placeholder, or null.
  _find(job) {
    const { editor, index } = this.view;
    const at = editor.mapPositions([job.pos], job.seq);
    const leaf = at && index.leafAt(at[0]);
    // Moved or cut and pasted elsewhere, or so long ago that the editor no
    // longer knows what happened since.
    if (leaf?.text.includes(job.src)) return leaf;
    return this._scan((text) => text.includes(job.src))?.leaf ?? null;
  }

  // The first leaf whose text `find` finds something in, and what it found.
  _scan(find) {
    const { editor, index } = this.view;
    const count = editor.blockCount();
    for (let lo = 0; lo < count; lo += SCAN) {
      for (const leaf of index.rowsBetween(lo, Math.min(count, lo + SCAN))) {
        const found = leaf.leaf && find(leaf.text);
        if (found) return { leaf, found };
      }
    }
    return null;
  }

  // Takes a placeholder out with the block boundary the paste made for it and
  // no other: the undo entry of the paste still has the rest of what the paste
  // put in, and a boundary taken from around it would be missed there.
  _remove({ src, seq, paste }, leaf) {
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
      const at = leaf.start + leaf.text.indexOf(src);
      cut(at, at + src.length);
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
