// Formatting commands for the DOM view: block attributes (alignment,
// indent, task state), list toggles, valued marks and clearing. Like
// commands.js they take a ctx ({editor, index, author, now}) and model
// positions only, so node tests run them on both backends. Each returns
// true when it changed the document; the view keeps the selection.
import { withUndoGroup } from '../undo-group.js';
import { PARAGRAPH, CODE, isListKind } from './model.js';
import { insertText, linkable, onlyAtoms, selectedBlocks, showsLink, setLeafKind, shiftIndent } from './commands.js';
import { formatting, setBlockFormat, setMark, setTextFormat } from './format-changes.js';
import { MARK_CODE } from '../canvas/layout.js';
import { TASK, atomLink, indentOf, linkExtent, trailingUrl, valueIn } from './format.js';
import { directionOf, ownDirection } from '../text-direction.js';

export const STYLE_KEYS = ['color', 'highlight', 'font', 'size'];
const MAX_SCAN_BLOCKS = 2000;
const ALL_BITS = 0x7f;

const leavesIn = (ctx, from, to) => ctx.index.leavesIn(Math.min(from, to), Math.max(from, to));

// `key` = `value` (null removes it) on every selected block.
export function setBlockAttrIn(ctx, from, to, key, value) {
  return setBlockAttrBy(ctx, from, to, key, () => value);
}

// `key` set on each selected block to what `valueOf` says of it, undefined
// leaving it as it is.
export function setBlockAttrBy(ctx, from, to, key, valueOf) {
  return setBlockFormat(formatting(ctx, [{ from, to, whole: ctx.whole }]), selectedBlocks(ctx, from, to), key, valueOf);
}

// Which way a block on screen reads. Code reads left to right unless told
// otherwise. With `index`, a line that has no letter of its own reads as the
// line before it, which is how the view draws it (followDirections in
// render.js): the lines of one container, pictures passed over.
export function blockDirection(r, index = null) {
  if (r.kind === CODE && !r.attrs.dir) return 'ltr';
  if (!index || r.attrs.dir || r.atom) return directionOf(r.attrs, r.text);
  const cell = index.cellOf(r);
  for (let at = r, n = 0; at && n < FOLLOWED && at.depth === r.depth && index.cellOf(at) === cell; at = index.prevLeaf(at), n++) {
    if (at.atom) continue;
    const own = at.attrs.dir ?? (at.kind === CODE ? 'ltr' : ownDirection(at.text));
    if (own) return own;
  }
  // Above the first line of a cell there is only its table.
  return (cell !== -1 && index.editor.tableAt?.(r.start)?.attrs?.dir) || 'ltr';
}

// How many empty lines in a row are looked through for the one above them.
const FOLLOWED = 64;

// Where text starts is stored as no alignment, so it follows the direction.
export function setAlignIn(ctx, from, to, align) {
  return setBlockAttrBy(ctx, from, to, 'align', (r) => (align === (blockDirection(r, ctx.index) === 'rtl' ? 'right' : 'left') ? null : align));
}

// Moves the selected blocks `delta` indent levels, within 0..8, a list item
// with everything nested under it. `listsOnly` limits it to list items,
// which is what Tab does.
export function changeIndent(ctx, from, to, delta, listsOnly = false) {
  return shiftIndent(formatting(ctx, [{ from, to, whole: ctx.whole }]), selectedBlocks(ctx, from, to).filter((r) => !listsOnly || isListKind(r.kind)), delta);
}

const listable = (ctx, from, to) => selectedBlocks(ctx, from, to).filter((r) => !r.atom);

// Whether every block in the range already is `kind`, null when there is
// none a list kind can go on.
export function allOfKind(ctx, from, to, kind) {
  const leaves = listable(ctx, from, to);
  return leaves.length ? leaves.every((r) => r.kind === kind) : null;
}

// Bulleted, numbered and checklist buttons: when every selected block is
// already `kind` (`off`, which a selection of several ranges decides over
// all of them) they become paragraphs, otherwise they all become `kind`,
// keeping their indent (Docs and Word). Atoms stay paragraphs.
export function toggleList(ctx, from, to, kind, off = allOfKind(ctx, from, to, kind)) {
  const leaves = listable(ctx, from, to);
  if (!leaves.length) return false;
  ctx = formatting(ctx, [{ from, to, whole: ctx.whole }]);
  withUndoGroup(ctx.editor, () => {
    for (const r of leaves) setLeafKind(ctx, r, off ? PARAGRAPH : kind);
  });
  return true;
}

// Ticks or unticks the task item holding `pos`.
export function toggleChecked(ctx, pos) {
  const leaf = ctx.index.leafAt(pos);
  if (!leaf || leaf.kind !== TASK) return false;
  return setBlockFormat(ctx, [leaf], 'checked', () => (leaf.attrs.checked === 'true' ? null : 'true'));
}

// What formatting the range carries: OR of mark bits and the set of valued
// mark keys, over the characters in [from, to).
function formatsIn(ctx, from, to) {
  let bits = 0;
  const keys = new Set();
  for (const r of leavesIn(ctx, from, to)) {
    if (r.atom) continue;
    let off = r.start;
    for (const [len, , marks, attrs] of r.spans) {
      const a = Math.max(off, from);
      const b = Math.min(off + len, to, r.start + r.len);
      off += len;
      if (b <= a) continue;
      bits |= marks;
      for (const k of Object.keys(attrs ?? {})) keys.add(k);
    }
  }
  return { bits, keys };
}

// Mod-\ and the clear button: every mark bit and every valued mark except
// the link goes, as Docs' "Clear formatting" keeps hyperlinks.
export function clearInline(ctx, from, to) {
  if (from > to) [from, to] = [to, from];
  if (from === to) return false;
  const { bits, keys } = formatsIn(ctx, from, to);
  const styleKeys = STYLE_KEYS.filter((k) => keys.has(k));
  if (!(bits & ALL_BITS) && !styleKeys.length) return false;
  ctx = formatting(ctx, [{ from, to }]);
  withUndoGroup(ctx.editor, () => {
    for (let bit = 1; bit <= 64; bit <<= 1) if (bits & bit) setMark(ctx, from, to, bit, false);
    for (const k of styleKeys) setTextFormat(ctx, from, to, k, null);
  });
  return true;
}

const hasText = (index, from, to) => !onlyAtoms(index, from, to);

export function setMarkAttrIn(ctx, from, to, key, value) {
  if (from > to) [from, to] = [to, from];
  if (from === to || !(key === 'link' ? linkable : hasText)(ctx.index, from, to)) return false;
  setTextFormat(ctx, from, to, key, value);
  return true;
}

// Gives each stretch of text in the range the size `next(size, kind)` says,
// where `size` is null for one that has the size of its kind of block. Null
// leaves it as it is.
export function stepSizeIn(ctx, from, to, next) {
  // Stretches that get the same size are written as one, over the ends of
  // blocks too, as each write is a step of its own.
  const runs = [];
  let open = null;
  for (const r of leavesIn(ctx, from, to)) {
    if (r.atom) {
      open = null;
      continue;
    }
    let off = r.start;
    for (const [len, , , attrs] of r.spans) {
      const a = Math.max(off, from);
      const b = Math.min(off + len, to, r.start + r.len);
      off += len;
      if (b <= a) continue;
      const size = next(attrs?.size ?? null, r.kind);
      if (size === null) open = null;
      else if (open?.size === size) open.to = b;
      else runs.push(open = { from: a, to: b, size });
    }
  }
  withUndoGroup(ctx.editor, () => {
    for (const r of runs) setTextFormat(ctx, r.from, r.to, 'size', r.size);
  });
  return runs.length > 0;
}

// The link around `pos` as absolute {from, to, href}, or null. That of a
// picture is around all of it.
export function linkAt(index, pos) {
  const leaf = index.leafAt(pos);
  if (!leaf || pos < leaf.start || pos > leaf.start + leaf.len) return null;
  if (leaf.atom) {
    const href = atomLink(leaf);
    return href && { from: leaf.start, to: leaf.start + leaf.len, href };
  }
  const ext = linkExtent(leaf.text, leaf.spans, pos - leaf.start);
  return ext ? { from: leaf.start + ext.from, to: leaf.start + ext.to, href: ext.href } : null;
}

// Inserts `text` at `pos` as a link, keeping the colour and the like that
// typing there would get. Returns the position after it.
export function insertLinkedText(ctx, pos, text, href, marks = -1) {
  const { 'was-link': was, ...attrs } = ctx.editor.markAttrsAt(pos);
  return insertText(ctx, pos, pos, text, marks, { ...attrs, link: href }).head;
}

// Turns the URL ending at `pos` into a link, as a space or Enter after one
// does in Docs and Word. Code, existing links and atoms are left alone.
export function autolinkAt(ctx, pos) {
  const leaf = ctx.index.leafAt(pos);
  if (!leaf || leaf.atom || leaf.kind === CODE || pos <= leaf.start || pos > leaf.start + leaf.len) return false;
  const found = trailingUrl(leaf.text.slice(0, pos - leaf.start));
  if (!found) return false;
  let off = 0;
  for (const [len, , marks, attrs] of leaf.spans) {
    if (off < found.end && off + len > found.start && ((marks & MARK_CODE) || attrs?.link)) return false;
    off += len;
  }
  setTextFormat(ctx, leaf.start + found.start, leaf.start + found.end, 'link', found.href);
  return true;
}

// What the toolbar shows for a selection: the focus block's kind and block
// attributes, and each valued mark's value when the whole selection has one.
// `mixed` has the names of what differs within the selection, so that a control
// shows no value rather than one that holds for a part, and `outdents` says
// whether any selected block has an indent to lose. `text` is false when only
// images and formulas are selected, `links` when it is only formulas.
// `ranges` are the view's selectionRanges(), by default the one of `sel`.
export function formatState(index, editor, sel, stickyAttrs = null, ranges = null) {
  const from = Math.min(sel.anchor, sel.head);
  const to = Math.max(sel.anchor, sel.head);
  ranges ??= [{ from, to }];
  let leaf = index.leafAt(sel.head);
  // A focus that only touches its block is outside what block commands
  // change, so the block above speaks for the selection.
  if (leaf && !ranges[0].whole && sel.head === leaf.start && from < leaf.start) leaf = index.prevLeaf(leaf) ?? leaf;
  const alignOf = (r) => r.attrs.align ?? (blockDirection(r, index) === 'rtl' ? 'right' : 'left');
  const state = {
    kind: leaf ? leaf.kind : PARAGRAPH,
    align: leaf ? alignOf(leaf) : 'left',
    indent: leaf ? indentOf(leaf.attrs) : 0,
    checked: leaf?.attrs.checked === 'true',
    lang: leaf?.attrs.lang ?? null,
    link: null,
    mixed: new Set(),
    outdents: Boolean(leaf && indentOf(leaf.attrs)),
    text: true,
    links: true,
  };
  // A select-all over a huge document is not worth a full scan per
  // selection change; the pickers then show no current value.
  const span = from === to ? 0 : index.editor.blockAt(to) - index.editor.blockAt(from);
  const pieces = [];
  const blocks = [];
  if (from === to) {
    if (leaf) pieces.push([leaf, from - leaf.start, from - leaf.start]);
  } else if (span <= MAX_SCAN_BLOCKS) {
    for (const range of ranges) {
      const leaves = index.leavesIn(range.from, range.to);
      for (const r of leaves) {
        const a = Math.max(range.from, r.start) - r.start;
        const b = Math.min(range.to, r.start + r.len) - r.start;
        if (b > a && !r.atom) pieces.push([r, a, b]);
      }
      blocks.push(...(range.whole ? leaves : index.blocksIn(range.from, range.to, leaves)));
    }
    const differ = (of, all) => all.some((r) => of(r) !== of(all[0]));
    if (differ((r) => r.kind, blocks.filter((r) => !r.atom))) state.mixed.add('kind');
    if (differ(alignOf, blocks)) state.mixed.add('align');
    state.outdents = blocks.some((r) => indentOf(r.attrs) > 0);
    state.text = blocks.some((r) => !r.atom);
    state.links = blocks.some(showsLink);
  } else {
    for (const what of ['kind', 'align', ...STYLE_KEYS]) state.mixed.add(what);
    state.outdents = true;
  }
  for (const key of STYLE_KEYS) {
    if (from === to && stickyAttrs) {
      state[key] = stickyAttrs[key] ?? null;
      continue;
    }
    let value;
    for (const [r, a, b] of pieces) {
      const v = valueIn(r.text, r.spans, a, b, key);
      if (value === undefined) value = v;
      if (v === undefined || value !== v) {
        state.mixed.add(key);
        value = null;
        break;
      }
    }
    state[key] = value ?? null;
  }
  const link = linkAt(index, sel.head);
  if (link && (from === to || (link.from <= from && link.to >= to) || linkAt(index, from)?.href === link.href)) state.link = link;
  return state;
}
