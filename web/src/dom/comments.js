// Comments for the DOM view, in the style of Docs and CKEditor: select text,
// press Mod-Alt-M (or the toolbar button) and write a comment; the text gets
// a highlight and a card in a margin panel beside the page, aligned to the
// anchor, with replies, resolve and delete. The anchor is the "comment" mark
// (see comments-core.js), so it follows the text through edits, undo and
// collaboration; the cards read from a CommentStore.
//
// The panel lives in the page next to the contentEditable root, never inside
// it, so the view's mutation observer never sees it. Cards are placed from
// anchor positions the core knows, not from the DOM alone: an anchor in a
// block the view has not rendered (a virtualized window) still gets a card,
// at the height the view estimates for that block.
import { addHook } from './view-hooks.js';
import { t, pageLocale } from './phrases.js';
import {
  COMMENT_KEY, TEXT_MAX, MAX_IDS, CommentStore, AnchorIndex, commentIds, addAnchor, removeAnchor, roomFor, takenOver, cutBack, newThreadId,
} from './comments-core.js';
import { MarginCards, orderCards } from './margin-cards.js';
import { shownOfWindow } from './place.js';
import { scrollTableTo } from './wide-table.js';
import { activeBy } from './tree.js';
import { imeKey, keyCombos } from './keymap.js';

const GAP = 8;
const CARD_ESTIMATE = 120;
// Cards further than this from the viewport are not built, so a document with
// thousands of comments keeps a small panel.
const BAND = 900;
const NEW_ID = '__new';

const el = (doc, tag, cls, text) => {
  const n = doc.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

function fmtTime(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString(pageLocale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

// Comment ids under leaf offset `off`: the character after it, or before it
// at the end of a leaf, as typing there would see.
function idsAtLeaf(leaf, off) {
  if (!leaf || !leaf.len) return [];
  if (leaf.atom) return commentIds(leaf.spans[0]?.[3]?.comment);
  const at = off < leaf.len ? off : leaf.len - 1;
  let pos = 0;
  for (const sp of leaf.spans) {
    if (at < pos + sp[0]) return commentIds(sp[3]?.comment);
    pos += sp[0];
  }
  return [];
}

export class Comments {
  // `fixed` is for the comments of an earlier version: to be read, not answered.
  constructor({ store = new CommentStore(), user = { id: 'you', name: t('comments.you') }, fixed = false } = {}) {
    this.store = store;
    this.fixed = fixed;
    this.user = user;
    this.view = null;
    this.active = null;
    this.pending = null;
    this.showResolved = false;
    this.index = null;
    this.cards = new Map();
    this.heights = new Map();
    this.drafts = new Map(); // thread id -> a reply that is not sent
    this._homeless = []; // { text, from, to, seq } of own comments a peer left no room for
    this._removed = new Set(); // threads deleted here, which a redo deletes again
    this._unhooks = [];
    this._raf = 0;
    this._wanted = false; // see _want
    this._button = null;
    this._abort = new AbortController();
    this._offStore = store.onChange(() => this._schedule());
  }

  // Binds to a (new) view; a remount drops the old panel and listeners.
  attach(view) {
    this.detach();
    this.view = view;
    // The undo history that could bring them back went with the last view.
    this.store.dropDeleted();
    this.index = new AnchorIndex(view.editor, COMMENT_KEY, { ids: commentIds, onReady: () => this._schedule() });
    const doc = view.doc;
    this.doc = doc;
    this.page = view.root.parentElement;
    this.scroller = view.scroller;
    this.panel = el(doc, 'aside', 'tpw-comments');
    this.panel.setAttribute('contenteditable', 'false');
    this.panel.setAttribute('aria-label', t('comments.label'));
    this.panel.hidden = true;
    this.page.appendChild(this.panel);
    this._margin = new MarginCards(this.page, { gap: GAP, moved: (tops) => this._moved(tops), dropped: () => this.setActive(null) });
    this._margin.hold(this.panel, () => this._schedule());
    this._unhooks.push(() => this._margin.remove());
    this.toggle = el(doc, 'button', 'tpw-cc-toggle');
    this.toggle.type = 'button';
    this.toggle.addEventListener('click', () => {
      this.showResolved = !this.showResolved;
      this._schedule();
    });
    this.panel.appendChild(this.toggle);
    this.composer = this._buildComposer();

    this._unhooks.push(view.highlights.define({ 'comment-pending': 'background:var(--tpw-comment-pending,rgba(26,86,219,.22))' }, { screen: true }));
    const hook = (name, fn) => this._unhooks.push(addHook(view, name, fn));
    hook('onChange', (ev) => {
      if (this.pending && ev?.kind !== 'comment' && !ev?.remote) this._followPending();
      if (ev?.kind === 'undo') this._revive = true;
      if (ev?.kind === 'undo' || ev?.kind === 'redo') this._stepped = true;
      this._carried = Boolean(ev?.remote);
      this._schedule();
    });
    hook('onSelectionChange', () => this._onSelection());
    // The highlight classes are repainted here, before the browser paints,
    // because a rebuilt block would otherwise flash unhighlighted for a frame.
    hook('onRender', () => {
      this._paintSpans();
      this._schedule();
    });

    // Remote edits move the range a composer is open on, the way they move
    // the view's own selection.
    // Another add-on may wrap this method after this one does, so taking the
    // wrapper off again only goes when it is still outermost; until then it
    // passes straight through.
    let bound = true;
    const orig = view.applyRemote;
    const applyRemote = (batch, own, extra = []) => {
      if (!bound) return orig.call(view, batch, own, extra);
      if (!this.pending) return orig.call(view, batch, own, extra);
      const out = orig.call(view, batch, own, [...extra, this.pending.from, this.pending.to]);
      const n = extra.length;
      this.pending = { from: out[n], to: out[n + 1], seq: view.editor.changeSeq() };
      return out.slice(0, n);
    };
    view.applyRemote = applyRemote;
    this._unhooks.push(() => {
      bound = false;
      if (view.applyRemote === applyRemote) view.applyRemote = orig;
    });

    const keydown = (e) => {
      if (keyCombos(e).includes('Mod-Alt-m')) {
        e.preventDefault();
        this.beginComment();
      }
    };
    const click = (e) => {
      const span = e.target.closest?.('.tpw-comment-on');
      if (!span) return;
      this.setActive(this._pickId(span));
      this._want();
    };
    view.root.addEventListener('keydown', keydown);
    view.root.addEventListener('click', click);
    this._unhooks.push(() => view.root.removeEventListener('keydown', keydown), () => view.root.removeEventListener('click', click));

    const win = doc.defaultView;
    const resize = () => this._schedule();
    win.addEventListener('resize', resize);
    // An on-screen keyboard shrinks what is visible, not the window.
    win.visualViewport?.addEventListener('resize', resize);
    this.scroller?.addEventListener('scroll', resize, { passive: true });
    this._unhooks.push(() => win.visualViewport?.removeEventListener('resize', resize));
    this._unhooks.push(() => win.removeEventListener('resize', resize), () => this.scroller?.removeEventListener('scroll', resize));
    if (win.ResizeObserver) {
      const ro = new win.ResizeObserver(resize);
      ro.observe(this.page);
      this._unhooks.push(() => ro.disconnect());
    }
    this._remove = view.use({
      name: 'comments',
      // Where the File menu finds the threads (export/index.js).
      comments: this,
      keymap: { 'Alt-F12': () => this.focusCard() },
      readOnlyChanged: (v, on) => {
        // The words wait in the field until a comment can be made again.
        this.composerSend.disabled = on;
        this._schedule();
      },
      covers: () => void this._schedule(),
      uncovers: () => void this._schedule(),
      destroy: () => this._unbind(),
    });
    this._paintSpans();
    this._schedule();
  }

  detach() {
    const remove = this._remove;
    this._remove = null;
    remove?.();
  }

  destroy() {
    this.detach();
    this._abort.abort();
    this._offStore();
  }

  _unbind() {
    for (const off of this._unhooks.splice(0)) off();
    this.panel?.remove();
    this.cards.clear();
    this._clearPendingHighlight();
    this.scroller?.classList.remove('tpw-has-comments');
    if (this._raf) this.doc.defaultView.cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.index?.dispose();
    this.index = null;
    this._was = null;
    this.view = null;
    this.pending = null;
  }

  // A toolbar button for adding a comment on the selection. It keeps the
  // editor's selection by not taking focus, and disables itself on a caret.
  bindButton(button) {
    this._button = button;
    const { signal } = this._abort;
    button.addEventListener('mousedown', (e) => e.preventDefault(), { signal });
    button.addEventListener('click', () => this.beginComment(), { signal });
    this._syncButton();
    return button;
  }

  _syncButton() {
    if (!this._button || !this.view) return;
    const { anchor, head } = this.view.sel;
    this._button.disabled = this.view.readOnly || !(this.pending || this._hasContent(Math.min(anchor, head), Math.max(anchor, head)));
  }

  // An empty line, which a selection may consist of, carries no comment.
  _hasContent(from, to) {
    const { index } = this.view;
    for (let leaf = from < to ? index.leafAt(from) : null; leaf && leaf.start < to; leaf = index.nextLeaf(leaf)) {
      if (Math.min(to, leaf.start + leaf.len) > Math.max(from, leaf.start)) return true;
    }
    return false;
  }

  // --- composing

  beginComment() {
    const view = this.view;
    if (!view || view.readOnly) return false;
    const { anchor, head } = view.getSelection();
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    if (!this._hasContent(from, to)) return false;
    this.pending = { from, to, seq: view.editor.changeSeq() };
    // Before anything is written, not after.
    this._say(roomFor(view.editor, from, to) ? '' : t('comments.full', MAX_IDS));
    this.active = null;
    this._margin.pick();
    this._highlightPending();
    this._want();
    this.refresh();
    this.composerText.focus();
    return true;
  }

  // The user went back to the text with a comment half written: it stays on
  // its words, unless those are gone.
  _followPending() {
    const { from, to, seq } = this.pending;
    // Who is still in the field did not make this edit: an upload ended, say.
    const writing = this.composerText.matches(':focus');
    const start = (writing || this.composerText.value.trim()) && this.view.mapPositions([from], seq);
    const end = start && this.view.mapPositions([to], seq, -1);
    // Where somebody else took the words away, what was written waits for
    // others.
    if (!end || (end[0] <= start[0] && from < to && !writing)) this.cancel();
    else this.pending = { from: start[0], to: Math.max(start[0], end[0]), seq: this.view.editor.changeSeq() };
  }

  cancel() {
    this._empty(this.composerText);
    this._close();
  }

  _close() {
    this.pending = null;
    this._clearPendingHighlight();
    this._schedule();
  }

  submit() {
    const text = this.composerText.value.trim();
    const p = this.pending;
    if (!text || !p || !this.view || this.view.readOnly) return null;
    const id = newThreadId();
    const view = this.view;
    // The mark first: a peer sees the thread arrive (or not) independently of
    // the document step, and a mark without a thread draws nothing.
    const done = view.command((ctx, f, t, sel) => (addAnchor(ctx, p.from, p.to, id) ? sel : null), 'comment');
    if (!done) {
      const full = p.to > p.from && !roomFor(view.editor, p.from, p.to);
      this._say(full ? t('comments.full', MAX_IDS) : t('comments.wordsGone'));
      return null;
    }
    this.pending = null;
    this._empty(this.composerText);
    this._clearPendingHighlight();
    const thread = this.store.addThread({ id, author: this.user, text });
    this.active = id;
    this._noteSelection();
    view.focus();
    this.refresh();
    view.announce(t('comments.added'));
    return thread;
  }

  // Programmatic add on a range, for tests and other add-ons.
  addComment(text, from, to) {
    this.view.setSelection(from, to);
    if (!this.beginComment()) return null;
    this.composerText.value = text;
    return this.submit();
  }

  reply(id, text) {
    const body = text.trim();
    if (!body) return null;
    const reply = this.store.reply(id, { author: this.user, text: body });
    // Nobody would see an answer to a comment that is resolved.
    if (reply) {
      this.store.setResolved(id, false);
      this.view?.announce(t('comments.replied'));
    }
    return reply;
  }

  resolve(id, resolved = true) {
    if (this.active === id && resolved) this.active = null;
    const done = this.store.setResolved(id, resolved);
    if (done) this.view?.announce(t(resolved ? 'comments.resolved' : 'comments.reopened'));
    return done;
  }

  // id -> where its text is (see AnchorIndex).
  get anchors() {
    return this.index?.anchors ?? new Map();
  }

  // One undo step removes the highlight everywhere the thread sits; undoing
  // it brings the anchor back and, through _revive, the thread.
  remove(id) {
    const view = this.view;
    if (!view || view.readOnly) return false;
    const anchor = this.index.update() ? this.anchors.get(id) ?? null : undefined;
    view.command((ctx, f, to, sel) => (removeAnchor(ctx, id, anchor) ? sel : null), 'comment');
    this.store.setDeleted(id, true);
    this._removed.add(id);
    if (this.active === id) this.active = null;
    this.refresh();
    view.announce(t('comments.deleted'));
    return true;
  }

  // --- selection and activation

  setActive(id, { reveal = false } = {}) {
    if (this.active === id) {
      if (reveal) this._reveal(id);
      return;
    }
    this.active = id;
    this._noteSelection();
    this._paintSpans();
    if (reveal) this._reveal(id);
    this._schedule();
  }

  // Puts the keyboard on the card of the comment at the caret, if any.
  // Escape there goes back to the text.
  focusCard() {
    if (this.active && !this.cards.has(this.active)) {
      this._want();
      this.refresh();
    }
    const card = this.cards.get(this.active);
    card?.reply.focus();
    return Boolean(card);
  }

  focusThread(id) {
    this.setActive(id, { reveal: true });
    this._want();
  }

  // The user asked for the card in use, and did not only pass with the caret: a
  // panel that lies over its place goes (see holdsCards).
  _want() {
    this._wanted = true;
    this._schedule();
  }

  // Makes a thread the active one and selects the text it is on, which also
  // brings that on screen, as Suggestions.select does.
  select(id) {
    this.index.update();
    const at = this.anchors.get(id);
    if (at) this.view.setSelection(at.from, at.to);
    this._margin.pick();
    this.focusThread(id);
  }

  _pickId(span) {
    const ids = commentIds(span.dataset.comment).filter((id) => this._shown(id));
    return ids.includes(this.active) ? this.active : ids[ids.length - 1] ?? null;
  }

  _shown(id) {
    const thread = this.store.get(id);
    return Boolean(thread) && !thread.deleted && (this.showResolved || !thread.resolved);
  }

  // Whether the selection is another one than at the last call.
  _noteSelection() {
    const { anchor, head } = this.view.sel;
    const seen = `${anchor}:${head}`;
    const moved = seen !== this._seen;
    this._seen = seen;
    return moved;
  }

  // The focused thread is the one the user's selection is in. A peer's edit
  // moves the caret along with its text, which says nothing about where the
  // user is looking, and neither does the text while they write a reply.
  _onSelection() {
    this._syncButton();
    const carried = this._carried;
    this._carried = false;
    if (!this._noteSelection() || carried || this.panel.contains(activeBy(this.panel))) return;
    const { anchor, head } = this.view.sel;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    let ids = this._idsAt(from);
    if (to > from) {
      const last = this._idsAt(to - 1);
      ids = ids.filter((id) => last.includes(id));
    }
    const was = this.active;
    this.setActive(ids.includes(was) ? was : ids[ids.length - 1] ?? null);
    // The colour behind the words is all else that tells of it.
    if (this.active !== was) this.view.announce(this.active ? t('comments.by', this.store.get(this.active).author.name) : '', { key: 'comment' });
  }

  _idsAt(pos) {
    const leaf = this.view.index.leafAt(pos);
    return leaf ? idsAtLeaf(leaf, pos - leaf.start).filter((id) => this._shown(id)) : [];
  }

  _reveal(id) {
    const span = this._spanFor(id);
    if (span) {
      scrollTableTo(span, span.getBoundingClientRect());
      this.view._scrollIntoView(span.getBoundingClientRect());
      return;
    }
    // Not rendered (virtualized): moving the caret there renders it, and the
    // next refresh finishes the scroll once the span exists.
    this.index.update();
    const a = this.anchors.get(id);
    if (!a) return;
    this._revealId = id;
    this.view.setSelection(a.from, a.from);
  }

  _spanFor(id) {
    for (const s of this.view.root.querySelectorAll('.tpw-comment')) {
      if (commentIds(s.dataset.comment).includes(id)) return s;
    }
    return null;
  }

  // The comments of one stretch of text are one value in the document, and
  // the last to write it wins. Of two made there at once one is left: the
  // author of the other puts it back beside it, and nobody else, or it would
  // come back from every side. And taking one's own comment back brings the
  // value from before it, without what others have added since.
  _keepAll() {
    const { view, index } = this;
    const was = this._was;
    const stepped = this._stepped;
    this._stepped = false;
    // The index makes new ones when any text or mark was touched.
    if (was?.anchors === index.anchors) return;
    const own = (id) => this.store.get(id)?.author.id === this.user.id;
    if (was && !view.readOnly) {
      const map = (positions, assoc) => view.mapPositions(positions, was.seq, assoc);
      const lost = takenOver(index, was.anchors, own, map);
      if (stepped) lost.push(...cutBack(index, was.anchors, (id) => !own(id) && !this._removed.has(id), map));
      const there = lost.filter(({ id }) => this.store.get(id)?.deleted === false);
      const back = there.filter((r) => !r.full);
      for (const { id, from, to, full } of there) {
        if (!full || index.anchors.has(id) || back.some((r) => r.id === id) || this.store.get(id).deleted) continue;
        this._homeless.push({ text: this.store.get(id).text, from, to, seq: view.editor.changeSeq() });
        this.store.setDeleted(id, true);
      }
      if (back.length) {
        view.applyUntracked((editor, ctx) => {
          for (const { id, from, to } of back) addAnchor(ctx, from, to, id);
        }, 'comment');
        index.update();
      }
    }
    this._was = { seq: view.editor.changeSeq(), anchors: index.anchors };
  }

  // Hands an own comment that a peer's left no room for back to its writer, in
  // the field for a new one once that is free.
  _handBack() {
    if (!this._homeless.length || this.pending || this.view.readOnly || this.composerText.value.trim()) return;
    const { text, from, to, seq } = this._homeless.shift();
    // Null is another document, where the words have no place yet.
    const start = this.view.mapPositions([from], seq)?.[0] ?? 0;
    const end = Math.max(start, this.view.mapPositions([to], seq, -1)?.[0] ?? 0);
    this.pending = { from: start, to: end, seq: this.view.editor.changeSeq() };
    this.composerText.value = text;
    this._say(t('comments.full', MAX_IDS));
  }

  // --- painting

  // Highlight classes from the store alone: shown threads light up, the
  // active one more strongly; unknown, resolved and deleted ids draw nothing.
  _paintSpans() {
    if (!this.view) return;
    for (const s of this.view.root.querySelectorAll('.tpw-comment')) {
      const ids = commentIds(s.dataset.comment);
      const on = ids.some((id) => this._shown(id) && !this.store.get(id).resolved);
      s.classList.toggle('tpw-comment-on', on);
      s.classList.toggle('tpw-comment-active', on && ids.includes(this.active));
    }
  }

  _highlightPending() {
    if (!this.pending) return;
    const range = this.view.highlights.rangeOf(this.pending.from, this.pending.to);
    if (range) this.view.highlights.set('comment-pending', [range], 1);
  }

  _clearPendingHighlight() {
    this.view?.highlights.delete('comment-pending');
  }

  _schedule() {
    if (this._raf || !this.view) return;
    const win = this.doc.defaultView;
    this._raf = win.requestAnimationFrame(() => {
      this._raf = 0;
      this.refresh();
    });
  }

  // --- the panel

  // The suggestion cards made these move.
  _moved(tops) {
    for (const [id, card] of this.cards) if (tops.has(id)) card.el.style.top = `${Math.round(tops.get(id))}px`;
    if (this.pending && tops.has(NEW_ID)) this.composer.style.top = `${Math.round(tops.get(NEW_ID))}px`;
    this.layout = tops;
    this._schedule();
  }

  refresh() {
    if (this.view && !this._margin.pressed) this.view.keepingFocus(() => this._refresh());
  }

  _refresh() {
    const { view } = this;
    this._raf && this.doc.defaultView.cancelAnimationFrame(this._raf);
    this._raf = 0;
    // With no threads there is nothing to place, and a document nobody
    // comments on is never read.
    if (!this.store.threads.size) this.index.track();
    else if (!this.index.update() && !this.pending) {
      // A change across a long document takes a scan of many slices. The
      // cards it has not got back to yet stay as they are.
      for (const id of this.cards.keys()) if (!this.anchors.has(id)) return;
    }
    const wanted = this._wanted;
    this._wanted = false;
    if (this._revive && this.index.ready) {
      this._revive = false;
      for (const t of this.store.threads.values()) if (t.deleted && this.anchors.has(t.id)) this.store.setDeleted(t.id, false);
    }
    if (this.index.ready) this._keepAll();
    this._handBack();
    this._paintSpans();
    this._syncButton();
    if (this.pending) this._highlightPending();

    // A reply in the making keeps its card when a peer resolves the thread, or
    // takes it or its text away.
    const written = this._writtenIn();
    const shown = this.store.list({ resolved: true }).filter((t) => this.anchors.has(t.id) && (this.showResolved || !t.resolved || t.id === written));
    const resolvedCount = this.store.list({ resolved: true }).filter((t) => t.resolved && this.anchors.has(t.id)).length;
    this.toggle.hidden = resolvedCount === 0;
    this.toggle.textContent = this.showResolved ? t('comments.hideResolved') : t('comments.showResolved', resolvedCount);
    const left = written && !shown.some((t) => t.id === written) ? this.cards.get(written).item : null;
    this.panel.hidden = !shown.length && !left && !this.pending && !resolvedCount;
    this.scroller?.classList.toggle('tpw-has-comments', !this.panel.hidden);
    if (this.active && this.active !== left?.id && !shown.some((t) => t.id === this.active)) this.active = null;
    if (this.panel.hidden) {
      for (const c of this.cards.values()) c.el.remove();
      this.cards.clear();
      this._margin.clear();
      this._margin.setFloor(0);
      return;
    }

    const pageTop = this.page.getBoundingClientRect().top;
    // Top and bottom of every rendered anchor.
    const spans = new Map();
    for (const s of view.root.querySelectorAll('.tpw-comment')) {
      const r = s.getBoundingClientRect();
      for (const id of commentIds(s.dataset.comment)) {
        const seen = spans.get(id);
        if (seen) seen.bottom = Math.max(seen.bottom, r.bottom - pageTop);
        else spans.set(id, { y: r.top - pageTop, bottom: r.bottom - pageTop });
      }
    }
    const rootTop = view.root.getBoundingClientRect().top - pageTop;
    const boxOf = (id, a) => {
      if (spans.has(id)) return spans.get(id);
      const hm = view._heights;
      if (!hm) return null;
      const y = rootTop + hm.yOfBlock(Math.min(a.idx, hm.count - 1));
      return { y, bottom: y };
    };
    let items = [];
    for (const t of shown) {
      const anchor = this.anchors.get(t.id);
      const box = boxOf(t.id, anchor);
      if (box) items.push({ id: t.id, ...box, at: anchor.from, thread: t });
    }
    if (left) items.push(left);
    if (this.pending) {
      const { from, to } = this.pending;
      const rectAt = (pos) => {
        const leaf = view._leafRowAt(pos);
        // A picture that is yet to load has no place but its line's.
        return leaf && (view._caretRect(leaf, pos) ?? leaf.el.getBoundingClientRect());
      };
      const a = rectAt(from);
      // To take the field out when its words are off the page would take the
      // keyboard from who writes in it.
      const box = a ? { y: a.top - pageTop, bottom: (rectAt(to) ?? a).bottom - pageTop } : boxOf(NEW_ID, { idx: view.editor.blockAt(from) });
      if (box) items.push({ id: NEW_ID, ...box, at: from });
    }
    const over = this.doc.defaultView.getComputedStyle(this.panel).getPropertyValue('--tpw-comments-over').trim() === '1';
    this._margin.setFloor(resolvedCount && !over ? this.toggle.offsetHeight + GAP : 0);
    if (over) {
      items = items.filter((it) => it.id === (this.pending ? NEW_ID : this.active));
      if (items.length && view._offer('holdsCards', this.panel, wanted)) items = [];
    }

    // Build only the cards near the viewport. Heights of the rest are the
    // last measured or an estimate, so the stack above a built card stays put.
    const shownPart = view._viewport();
    const lo = shownPart.top - pageTop - BAND;
    const hi = shownPart.bottom - pageTop + BAND;
    const near = (top, h) => top + h >= lo && top <= hi;
    let tops = null;
    for (let pass = 0; pass < 3; pass++) {
      const sized = items.map((it) => ({ ...it, h: this.heights.get(it.id) ?? CARD_ESTIMATE }));
      tops = over
        ? this._margin.float(sized[0], lo + BAND, hi - BAND)
        : this._margin.layout(sized, this.pending ? NEW_ID : this.active, { lo: lo + BAND, hi: hi - BAND });
      let moved = false;
      const keep = new Set();
      for (const it of items) {
        const top = tops.get(it.id);
        const h = this.heights.get(it.id) ?? CARD_ESTIMATE;
        const isActive = it.id === this.active || it.id === NEW_ID;
        if (!near(top, h) && !isActive) continue;
        keep.add(it.id);
        const card = it.id === NEW_ID ? { el: this.composer } : this._card(it.thread);
        card.item = it;
        if (card.el.parentNode !== this.panel) this.panel.appendChild(card.el);
        if (card.grow) this._grow(card.reply);
        card.grow = false;
        card.el.style.top = `${Math.round(top)}px`;
        if (it.id !== NEW_ID) card.el.classList.toggle('tpw-active', it.id === this.active);
        const measured = card.el.offsetHeight;
        if (measured && measured !== this.heights.get(it.id)) {
          this.heights.set(it.id, measured);
          moved = true;
        }
      }
      for (const [id, c] of this.cards) {
        if (!keep.has(id)) {
          c.el.remove();
          this.cards.delete(id);
        }
      }
      if (!keep.has(NEW_ID)) this.composer.remove();
      if (!moved) break;
    }
    const inText = items.filter((it) => it.id === NEW_ID || this.cards.has(it.id)).sort((a, b) => a.at - b.at);
    orderCards(this.panel, inText.map((it) => (it.id === NEW_ID ? this.composer : this.cards.get(it.id).el)));
    this.layout = tops;
    if (this._revealId && this._spanFor(this._revealId)) {
      const id = this._revealId;
      this._revealId = null;
      this._reveal(id);
    }
    // Virtualized heights settle after a render (estimates become measured),
    // which moves anchors without any event; repeat until the layout is stable.
    const sig = view._heights ? items.map((it) => Math.round(it.y)).join() : '';
    if (sig !== this._sig) {
      this._sig = sig;
      if (sig) this._schedule();
    }
  }

  // The thread whose reply field somebody is in, their first word written or
  // not.
  _writtenIn() {
    const active = activeBy(this.panel);
    for (const [id, card] of this.cards) if (card.reply === active) return id;
    return null;
  }

  _card(thread) {
    const sig = `${thread.text}|${thread.resolved}|${thread.replies.map((r) => r.id).join(',')}|${this.anchors.has(thread.id)}|${this.anchors.get(thread.id)?.quote}|${this.view.readOnly}`;
    let card = this.cards.get(thread.id);
    if (!card) this.cards.set(thread.id, (card = this._newCard(thread.id)));
    if (card.sig === sig) return card;
    card.sig = sig;
    // All but the form: a reply is being written there while a peer answers
    // or edits the text the comment is on. Whoever has scrolled on since is not
    // brought back to the card.
    const active = activeBy(this.panel);
    const at = [...card.el.querySelectorAll('button')].indexOf(active);
    while (card.el.firstChild !== card.form) card.el.firstChild.remove();
    card.form.before(...this._cardParts(thread));
    card.el.classList.toggle('tpw-resolved', Boolean(thread.resolved));
    card.el.setAttribute('aria-label', `${t('comments.by', thread.author.name)}: ${thread.text}`);
    if (at >= 0 && activeBy(this.panel) !== active) {
      // The same button, unless it does something else now.
      const now = card.el.querySelectorAll('button')[at];
      (now?.className === active.className && now.textContent === active.textContent ? now : card.reply).focus({ preventScroll: true });
    }
    return card;
  }

  // What a card shows of its thread, above the form for a reply.
  _cardParts(thread) {
    const doc = this.doc;
    const head = el(doc, 'div', 'tpw-cc-head');
    const by = el(doc, 'span', 'tpw-cc-by');
    by.append(el(doc, 'span', 'tpw-cc-author', thread.author.name), el(doc, 'time', 'tpw-cc-time', fmtTime(thread.time)));
    head.append(by);
    const actions = el(doc, 'span', 'tpw-cc-actions');
    const act = (cls, label, fn) => {
      const b = el(doc, 'button', cls, label);
      b.type = 'button';
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
        // The button is gone, and Undo is a key of the text.
        this.view?.focus();
      });
      actions.appendChild(b);
    };
    if (!this.fixed) act('tpw-cc-resolve', t(thread.resolved ? 'comments.reopen' : 'comments.resolve'), () => this.resolve(thread.id, !thread.resolved));
    // Deleting takes the highlight out of the document.
    if (!this.view.readOnly) act('tpw-cc-delete', t('comments.delete'), () => this.remove(thread.id));
    head.appendChild(actions);
    const parts = [head];
    const quote = this.anchors.get(thread.id)?.quote;
    if (quote) parts.push(el(doc, 'blockquote', 'tpw-cc-quote', quote));
    parts.push(el(doc, 'div', 'tpw-cc-body', thread.text));
    for (const r of thread.replies) {
      const rep = el(doc, 'div', 'tpw-cc-reply');
      const rh = el(doc, 'div', 'tpw-cc-head');
      rh.append(el(doc, 'span', 'tpw-cc-author', r.author.name), el(doc, 'time', 'tpw-cc-time', fmtTime(r.time)));
      rep.append(rh, el(doc, 'div', 'tpw-cc-body', r.text));
      parts.push(rep);
    }
    if (!this.anchors.has(thread.id)) {
      const gone = el(doc, 'div', 'tpw-cc-note', t('comments.wordsGone'));
      gone.setAttribute('role', 'alert');
      parts.push(gone);
    }
    return parts;
  }

  _newCard(id) {
    const doc = this.doc;
    const root = el(doc, 'div', 'tpw-comment-card');
    root.dataset.thread = id;
    root.setAttribute('role', 'group');
    const form = el(doc, 'form', 'tpw-cc-replyform');
    form.hidden = this.fixed;
    const reply = el(doc, 'textarea', 'tpw-cc-reply-input');
    reply.rows = 1;
    reply.placeholder = t('comments.reply');
    reply.setAttribute('aria-label', t('comments.reply'));
    const send = el(doc, 'button', 'tpw-cc-reply-send', t('comments.reply'));
    send.type = 'submit';
    form.append(reply, send);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      // Nobody would see it. The card says why.
      if (!this.anchors.has(id) || !this.reply(id, reply.value)) return;
      this._empty(reply);
      this.drafts.delete(id);
    });
    this._growing(reply);
    // A card goes when it is far from the screen, and what is half written
    // in it has to be there when it comes back.
    reply.value = this.drafts.get(id) ?? '';
    reply.addEventListener('input', () => {
      if (reply.value) this.drafts.set(id, reply.value);
      else this.drafts.delete(id);
    });
    reply.addEventListener('blur', () => this._schedule());
    reply.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    root.append(form);
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || imeKey(e)) return;
      activeBy(root)?.blur();
      this.view?.focus();
    });
    root.addEventListener('mousedown', (e) => {
      if (!e.target.closest('button, textarea')) e.preventDefault();
    });
    root.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      // Whoever goes to the field keeps the selection they come back to.
      if (e.target.closest('textarea')) {
        this._margin.pick();
        this.focusThread(id);
        return;
      }
      this.select(id);
      this.view?.focus();
    });
    root.addEventListener('focusin', () => {
      this._margin.pick();
      this.setActive(id);
    });
    return { el: root, form, reply, sig: null, grow: Boolean(reply.value) };
  }

  // A field shows all that is written in it, up to a third of the window.
  _growing(field) {
    // More than a comment holds would be cut off without a word.
    field.maxLength = TEXT_MAX;
    field.addEventListener('input', () => {
      this._grow(field);
      this._schedule();
    });
  }

  _grow(field) {
    field.style.height = '';
    const border = field.offsetHeight - field.clientHeight;
    const { top, bottom } = shownOfWindow(this.doc.defaultView);
    const most = (bottom - top) / 3;
    if (field.scrollHeight > field.clientHeight) field.style.height = `${Math.min(field.scrollHeight + border, most)}px`;
  }

  // Why the comment being written could not be made.
  _say(why) {
    this.composerNote.textContent = why;
    this._schedule();
  }

  _empty(field) {
    field.value = '';
    field.style.height = '';
  }

  _buildComposer() {
    const doc = this.doc;
    const root = el(doc, 'form', 'tpw-comment-card tpw-comment-composer');
    root.setAttribute('aria-label', t('comments.new'));
    const text = el(doc, 'textarea', 'tpw-cc-new');
    text.rows = 2;
    text.placeholder = t('comments.comment');
    text.setAttribute('aria-label', t('comments.comment'));
    const row = el(doc, 'div', 'tpw-cc-row');
    const ok = el(doc, 'button', 'tpw-cc-submit', t('comments.comment'));
    ok.type = 'submit';
    this.composerSend = ok;
    const no = el(doc, 'button', 'tpw-cc-cancel', t('comments.cancel'));
    no.type = 'button';
    row.append(ok, no);
    const note = el(doc, 'div', 'tpw-cc-note');
    note.setAttribute('role', 'alert');
    this.composerNote = note;
    root.append(text, note, row);
    root.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submit();
    });
    no.addEventListener('click', () => {
      this.cancel();
      this.view?.focus();
    });
    text.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        this.submit();
      } else if (e.key === 'Escape' && !imeKey(e)) {
        e.preventDefault();
        // What was written is not lost to one key; Cancel is for that.
        if (!text.value.trim()) this.cancel();
        this.view?.focus();
      }
    });
    this._growing(text);
    this.composerText = text;
    return root;
  }
}
