// Going back to an earlier version, by changing only what is different. No DOM
// here.
//
// Putting the whole old document in would be simpler, but every caret would go
// to its start, comments made since would go from text that is the same in
// both, and what others type at that moment would end up at the end of it all.
// So blocks that are the same are not touched, a paragraph that was edited gets
// back the words that differ, and the rest is replaced in whole blocks.
import { PAGE_SETUP_KEYS, isOfDocument } from './format-attrs.js';
import { commentIds } from './dom/comments-core.js';
import { diffWords, matchDocs, pageOf, sliceRuns } from './version-diff.js';
import { NEVER } from './dom/sliced.js';

const SUGGESTED = /^(?:ins|del|split|join|was-.*)$/;
// A table, a row and a cell.
const HOLDERS = new Set([11, 12, 13]);

// More edits than this in one go would hold up the page here and at every peer.
const MAX_OPS = 600;

const own = (attrs) => Object.fromEntries(Object.entries(attrs ?? {}).filter(([key]) => !isOfDocument(key) && key !== 'comment'));
const differing = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => a[key] !== b[key]);
const looksSame = (a, b) => (a.marks ?? 0) === (b.marks ?? 0) && !differing(own(a.attrs), own(b.attrs)).length;

// What has to be done to the document `now` to have `then`, both lists of
// blocks as `toJSON` writes them. Null when nothing has to be. `keeps(id)`
// says of a comment whether there is still something to show for it.
export function* planRestore(now, then, { isAtom = () => false, keeps = () => true, pacer = NEVER } = {}) {
  const { steps, names } = yield* matchDocs(now, then, { isAtom, pacer });
  // Each replaces the blocks from `first` to `end` with those of `then` from
  // `from` to `until`, or only changes the `leaves`.
  let ops = [];
  let [at, got] = [0, 0];
  let open = null;
  for (const { a, b, same } of steps) {
    if (pacer.due()) yield;
    const leaves = a && b && !same ? yield* inPlace(a, b, names, keeps, pacer) : null;
    if (same) open = null;
    else if (leaves || !open) {
      const op = { first: at, end: a?.end ?? at, from: got, until: b?.end ?? got, leaves };
      ops.push(op);
      open = leaves ? null : op;
    } else {
      open.end = a?.end ?? at;
      open.until = b?.end ?? got;
    }
    at = a?.end ?? at;
    got = b?.end ?? got;
  }
  for (let apart = 0; ops.length > MAX_OPS; apart = 2 * apart + 1) {
    const fewer = [];
    for (const op of ops) {
      const last = fewer.at(-1);
      if (last && op.first - last.end <= apart) Object.assign(last, { end: op.end, until: op.until, leaves: null });
      else fewer.push(op);
    }
    ops = fewer;
  }
  for (const op of ops) {
    if (pacer.due()) yield;
    op.blocks = then.slice(op.from, op.until).map((x) => putBlock(x, keeps));
  }
  const [was, page] = [pageOf(now), pageOf(then)];
  const setup = differing(was, page).length ? page : null;
  return ops.length || setup ? { ops, setup, hadPage: was.page } : null;
}

function putRun(run, keeps) {
  if (!run.attrs?.comment) return run;
  const { comment, ...attrs } = run.attrs;
  const ids = commentIds(comment).filter(keeps);
  return { ...run, attrs: ids.length ? { ...attrs, comment: ids.join(' ') } : attrs };
}

const putBlock = (block, keeps) => ({
  ...block,
  attrs: Object.fromEntries(Object.entries(block.attrs ?? {}).filter(([key]) => !isOfDocument(key))),
  runs: (block.runs ?? []).map((r) => putRun(r, keeps)),
});

// The changes in each paragraph of `a`, when it can become `b` without any
// block coming or going, or null.
function* inPlace(a, b, names, keeps, pacer) {
  if (a.kids.length !== b.kids.length || names.whole(a) || names.whole(b)) return null;
  const [x, y] = [a.block, b.block];
  const keys = differing(own(x.attrs), own(y.attrs));
  if (keys.some((key) => SUGGESTED.test(key)) || (x.kind !== y.kind && [x.kind, y.kind].some((kind) => HOLDERS.has(kind)))) return null;
  const out = [];
  if (keys.length || x.kind !== y.kind) out.push({ at: a.at, kind: x.kind === y.kind ? null : y.kind, attrs: own(y.attrs), texts: [] });
  if (a.kids.length) {
    for (let i = 0; i < a.kids.length; i++) {
      if (names.key(a.kids[i]) === names.key(b.kids[i])) continue;
      const inner = yield* inPlace(a.kids[i], b.kids[i], names, keeps, pacer);
      if (!inner) return null;
      out.push(...inner);
    }
    return out;
  }
  const texts = yield* textChanges(a, b, names, keeps, pacer);
  if (!texts) return null;
  if (texts.length) {
    if (!out.length) out.push({ at: a.at, kind: null, attrs: null, texts });
    else out[0].texts = texts;
  }
  return out;
}

// [{ from, to, runs }] in the text of `a`, in order and apart from each other.
function* textChanges(a, b, names, keeps, pacer) {
  const parts = yield* diffWords(a, b, names, pacer);
  if (!parts) return null;
  const spans = [];
  const change = (from, to, start, end) => {
    const last = spans.at(-1);
    if (last && last.to === from && last.end === start) Object.assign(last, { to, end });
    else spans.push({ from, to, start, end });
  };
  let [i, j] = [0, 0];
  for (const p of parts) {
    const n = p.to - p.from;
    if (p.kind < 0) {
      change(i, i + n, j, j);
      i += n;
    } else if (p.kind > 0) {
      change(i, i, j, j + n);
      j += n;
    } else {
      const until = i + n;
      while (i < until) {
        const [[was], [now]] = [sliceRuns(a.block.runs, i, until), sliceRuns(b.block.runs, j, j + until - i)];
        const step = Math.min(was.text.length, now.text.length);
        if (!looksSame(was, now)) change(i, i + step, j, j + step);
        i += step;
        j += step;
      }
    }
  }
  return spans.map(({ from, to, start, end }) => ({ from, to, runs: sliceRuns(b.block.runs, start, end).map((r) => putRun(r, keeps)) }));
}

// Carries out a plan that was made for the document as it is in `editor`. The
// caller makes one undo step of it. From the end on, as the indices are those
// of before.
export function applyRestore(editor, { ops, setup, hadPage }, author, time) {
  for (let i = ops.length - 1; i >= 0; i--) {
    const { first, end, blocks, leaves } = ops[i];
    if (!leaves || !leaves.toReversed().every((leaf) => changeLeaf(editor, leaf, author, time))) editor.putBlocks(first, end, { v: 1, blocks }, author, time);
  }
  if (!setup) return;
  // It is on the first block, which can be another one now.
  editor.keepPage(author, time);
  if (setup.page !== hadPage) editor.setPage(setup.page ?? null, author, time);
  const has = editor.pageSetup();
  for (const key of PAGE_SETUP_KEYS) if (has[key] !== setup[key]) editor.setBlockAttrAt(0, key, setup[key] ?? null, author, time);
}

// Returns whether it became what it should.
function changeLeaf(editor, { at, kind, attrs, texts }, author, time) {
  for (const { from, to, runs } of texts.toReversed()) editor.putRuns(at, from, to, runs, author, time);
  if (kind !== null) {
    const [{ pos }] = editor.blocks(at, at + 1);
    editor.setBlockKind(pos, pos, kind, author, time);
    if (editor.blocks(at, at + 1)[0].kind !== kind) return false;
  }
  if (!attrs) return true;
  const has = own(editor.blockAttrs(at));
  return differing(has, attrs).every((key) => editor.setBlockAttrAt(at, key, attrs[key] ?? null, author, time));
}
