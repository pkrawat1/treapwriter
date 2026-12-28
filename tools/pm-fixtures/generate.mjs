// Dev-only fixture generator: drives REAL ProseMirror (prosemirror-model +
// prosemirror-transform, with node/mark specs sourced from
// prosemirror-schema-basic/-schema-list/-tables) to produce doc/step JSON
// fixtures for crates/treapwriter-pm-bridge/tests/fixtures/*.json. Never
// invoked by `cargo test` — fixtures are committed files; see the crate
// README's "Fixture validation" section.
//
// ## Schema naming
//
// The bridge's schema mapping (crates/treapwriter-pm-bridge/src/schema_map.rs)
// targets the camelCase PM node/mark type names a Tiptap editor
// emits — "bulletList"/"orderedList"/"listItem"/"codeBlock"/
// "hardBreak"/"tableRow"/"tableCell"/"tableHeader", marks "bold"/"italic"/
// "underline"/"code" — NOT the snake_case names prosemirror-schema-basic/
// -schema-list/-tables ship out of the box ("code_block"/"hard_break"/
// "bullet_list"/"ordered_list"/"list_item"/"table_row"/"table_cell"/
// "table_header", marks "strong"/"em", no "underline" mark at all). Building
// fixtures against the packages' own default names would silently produce
// JSON the bridge's classify_node/map_mark can't recognize (falling through
// to the "unknown node/mark" paths instead of exercising the real
// list/table/mark handling this task needs to cover) — so `buildSchema`
// below reuses each package's real NodeSpec/MarkSpec content models and
// attrs (still genuinely "real ProseMirror" — same content expressions,
// same attrs, same Transform/Schema machinery) under the renamed keys the
// bridge actually expects, patching the couple of content-expression
// strings that reference a renamed child type by name.
import { Schema, Slice, Fragment } from "prosemirror-model";
import { Transform } from "prosemirror-transform";
import { schema as basicSchema } from "prosemirror-schema-basic";
import { addListNodes } from "prosemirror-schema-list";
import { tableNodes } from "prosemirror-tables";
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, "..", "..", "crates", "treapwriter-pm-bridge", "tests", "fixtures");

function buildSchema() {
  const withLists = addListNodes(basicSchema.spec.nodes, "paragraph block*", "block");
  const tables = tableNodes({ tableGroup: "block", cellContent: "block+", cellAttributes: {} });

  const nodes = {
    doc: { content: "block+" },
    paragraph: withLists.get("paragraph"),
    blockquote: withLists.get("blockquote"),
    heading: withLists.get("heading"),
    text: withLists.get("text"),
    image: withLists.get("image"),
    hardBreak: { ...withLists.get("hard_break") },
    codeBlock: { ...withLists.get("code_block") },
    // content renamed list_item -> listItem (the only reference to a
    // renamed type name in either spec's own content expression).
    bulletList: { ...withLists.get("bullet_list"), content: "listItem+" },
    orderedList: { ...withLists.get("ordered_list"), content: "listItem+" },
    listItem: { ...withLists.get("list_item") },
    // content renamed table_row -> tableRow / table_cell|table_header ->
    // tableCell|tableHeader; attrs (colspan/rowspan/colwidth) reused as-is.
    table: { ...tables.table, content: "tableRow+" },
    tableRow: { ...tables.table_row, content: "(tableCell | tableHeader)*" },
    tableCell: { ...tables.table_cell },
    tableHeader: { ...tables.table_header },
  };

  const marks = {
    bold: basicSchema.spec.marks.get("strong"),
    italic: basicSchema.spec.marks.get("em"),
    underline: {},
    code: basicSchema.spec.marks.get("code"),
  };

  return new Schema({ nodes, marks });
}

const schema = buildSchema();

// Sanity-check the renamed schema actually round-trips through
// classify_node's expected vocabulary before generating anything against
// it — fail loudly here rather than produce fixtures the Rust side quietly
// can't parse.
for (const name of [
  "doc", "paragraph", "blockquote", "heading", "codeBlock", "bulletList",
  "orderedList", "listItem", "table", "tableRow", "tableCell", "tableHeader",
  "hardBreak", "image", "text",
]) {
  if (!schema.nodes[name]) throw new Error(`schema missing node type: ${name}`);
}
for (const name of ["bold", "italic", "underline", "code"]) {
  if (!schema.marks[name]) throw new Error(`schema missing mark type: ${name}`);
}

// ---------------------------------------------------------------------------
// Position-finding helpers (real prosemirror-model traversal — no hand
// arithmetic, so a mistake here throws instead of silently mispositioning an
// edit).
// ---------------------------------------------------------------------------

/** PM position immediately before the first occurrence of `needle` in the doc's text. */
function posBeforeText(doc, needle) {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isText && node.text.includes(needle)) {
      found = pos + node.text.indexOf(needle);
      return false;
    }
  });
  if (found < 0) throw new Error(`posBeforeText: not found: ${JSON.stringify(needle)}`);
  return found;
}

/** PM position immediately after the first occurrence of `needle` in the doc's text. */
function posAfterText(doc, needle) {
  return posBeforeText(doc, needle) + needle.length;
}

/**
 * `{start, end}` of the CONTENT range (i.e. excluding the block's own
 * open/close tokens) of the first textblock for which `matchFn(node)` is
 * true.
 */
function findBlockContentRange(doc, matchFn) {
  let result = null;
  doc.descendants((node, pos) => {
    if (result) return false;
    if (node.isTextblock && matchFn(node)) {
      result = { start: pos + 1, end: pos + 1 + node.content.size, nodeStart: pos, node };
      return false;
    }
  });
  if (!result) throw new Error("findBlockContentRange: no matching textblock");
  return result;
}

/** Mirrors prosemirror-commands' `defaultBlockAt` (a tiny, stable helper —
 * inlined here rather than pulling in prosemirror-commands as a sixth
 * devDependency, see this file's module doc comment): the first textblock
 * type reachable from `match` with no required attrs. */
function defaultBlockAt(match) {
  for (let i = 0; i < match.edgeCount; i++) {
    const { type } = match.edge(i);
    if (type.isTextblock && !type.hasRequiredAttrs()) return type;
  }
  return null;
}

/**
 * Mirrors real `splitBlock`'s `typesAfter` computation for a depth-1 split
 * at `pos`: `undefined` (same type both sides) unless `pos` sits at the end
 * of its parent block AND the grandparent's content model has a distinct
 * default block type to offer for what comes next (e.g. paragraph after a
 * heading) — this is the exact mechanism real ProseMirror uses to emit a
 * trailing PARAGRAPH, not a second HEADING, on Enter at a heading's end.
 */
function splitTypesAfter(doc, pos) {
  const $pos = doc.resolve(pos);
  const atEnd = $pos.parentOffset === $pos.parent.content.size;
  if (!atEnd || $pos.depth === 0) return undefined;
  const match = $pos.node(-1).contentMatchAt($pos.indexAfter(-1));
  const deflt = defaultBlockAt(match);
  return deflt ? [{ type: deflt }] : undefined;
}

// ---------------------------------------------------------------------------
// Fixture assembly
// ---------------------------------------------------------------------------

/**
 * Builds one fixture: parses `docBeforeJson` through the real schema, runs
 * `apply(tr)` (a sequence of real Transform method calls), and records
 * every step this produced with the doc snapshot immediately after THAT
 * step (`Transform.docs[i+1]`, or `tr.doc` for the last step) — per-step
 * snapshots are what let `tests/replay.rs` resync mid-sequence on
 * `NeedsResync` and keep going, rather than only being able to recover at
 * the very end.
 */
function makeFixture(name, docBeforeJson, author, apply) {
  const docBefore = schema.nodeFromJSON(docBeforeJson);
  docBefore.check();
  const tr = new Transform(docBefore);
  apply(tr);
  if (tr.steps.length === 0) {
    throw new Error(`${name}: apply() produced zero steps`);
  }
  const steps = tr.steps.map((step, i) => {
    const docAfter = i + 1 < tr.docs.length ? tr.docs[i + 1] : tr.doc;
    docAfter.check();
    return { json: step.toJSON(), author, doc_after_step: docAfter.toJSON() };
  });
  return {
    name,
    source: "prosemirror",
    doc_before: docBefore.toJSON(),
    steps,
    doc_after: tr.doc.toJSON(),
  };
}

const fixtures = [];

// 1. Typing run: several sequential inserts at the growing end of one
// paragraph (native `replace`, pure inline text, applied 3x in one
// fixture — exercises multi-step native replay in sequence).
fixtures.push(
  makeFixture(
    "01_typing_run",
    {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }],
    },
    1,
    (tr) => {
      // `Transform` (prosemirror-transform) has no `insertText` convenience
      // (that's `Transaction`, from prosemirror-state, not a devDependency
      // here) — `insert` with a bare text node is the equivalent real
      // `replace` step.
      const insertText = (t, pos) => tr.insert(pos, schema.text(t));
      insertText("!", posAfterText(tr.doc, "world"));
      insertText(" Nice to", posAfterText(tr.doc, "world!"));
      insertText(" see you", posAfterText(tr.doc, "Nice to"));
    },
  ),
);

// 2. Enter mid-paragraph: plain `splitBlock`-shaped split, not at a block
// end, so both halves keep the same (paragraph) type.
fixtures.push(
  makeFixture(
    "02_enter_mid_paragraph",
    {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }],
    },
    1,
    (tr) => {
      const pos = posBeforeText(tr.doc, "world");
      tr.split(pos, 1, splitTypesAfter(tr.doc, pos));
    },
  ),
);

// 3. Backspace join: two paragraphs, cursor at the start of the second —
// delete spanning exactly the close(A)+open(B) boundary, same shape as
// `crate::steps::tests::backspace_joins_two_paragraphs`, now grounded in a
// real PM step instead of a hand-authored one.
fixtures.push(
  makeFixture(
    "03_backspace_join",
    {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "hello" }] },
        { type: "paragraph", content: [{ type: "text", text: "world" }] },
      ],
    },
    1,
    (tr) => {
      const a = findBlockContentRange(tr.doc, (n) => n.textContent === "hello");
      const b = findBlockContentRange(tr.doc, (n) => n.textContent === "world");
      tr.delete(a.end, b.start);
    },
  ),
);

// 4. Marks: addMark bold over a range, then removeMark over part of it.
fixtures.push(
  makeFixture(
    "04_marks_add_remove",
    {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello world" }] }],
    },
    1,
    (tr) => {
      const from = posBeforeText(tr.doc, "hello");
      const to = posAfterText(tr.doc, "hello");
      tr.addMark(from, to, schema.marks.bold.create());
      tr.removeMark(from, from + 3, schema.marks.bold);
    },
  ),
);

// 5. List edit: Enter inside a bullet item's paragraph (mid-word, not at
// the item's end) — real `splitListItem` shape (depth-2 split, listItem +
// paragraph together), same type both sides.
fixtures.push(
  makeFixture(
    "05_list_enter_splits_item",
    {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "aa" }] }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }] },
          ],
        },
      ],
    },
    1,
    (tr) => {
      const pos = posBeforeText(tr.doc, "lo");
      tr.split(pos, 2);
    },
  ),
);

// 6. setBlockType para -> heading, bare paragraph outside any container
// (exercises the fast path, not the container-run NeedsResync gate).
fixtures.push(
  makeFixture(
    "06_set_block_type_para_to_heading",
    {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Convert me" }] },
        { type: "paragraph", content: [{ type: "text", text: "stay put" }] },
      ],
    },
    1,
    (tr) => {
      const r = findBlockContentRange(tr.doc, (n) => n.textContent === "Convert me");
      tr.setBlockType(r.start, r.end, schema.nodes.heading, { level: 2 });
    },
  ),
);

// 7. Table cell text edit: plain inline insert inside one cell's paragraph
// — no structural change, native `replace` path.
fixtures.push(
  makeFixture(
    "07_table_cell_text_edit",
    {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "A" }] }] },
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "B" }] }] },
              ],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "C" }] }] },
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "D" }] }] },
              ],
            },
          ],
        },
      ],
    },
    1,
    (tr) => {
      tr.insert(posAfterText(tr.doc, "C"), schema.text("X"));
    },
  ),
);

// 8. Multi-block paste: a 2-paragraph slice (openStart=0/openEnd=0) dropped
// into the gap between two existing paragraphs.
fixtures.push(
  makeFixture(
    "08_multi_block_paste",
    {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "one" }] },
        { type: "paragraph", content: [{ type: "text", text: "two" }] },
      ],
    },
    1,
    (tr) => {
      const one = findBlockContentRange(tr.doc, (n) => n.textContent === "one");
      const gap = one.nodeStart + one.node.nodeSize;
      const p1 = schema.nodes.paragraph.create(null, schema.text("NEW1"));
      const p2 = schema.nodes.paragraph.create(null, schema.text("NEW2"));
      const slice = new Slice(Fragment.fromArray([p1, p2]), 0, 0);
      tr.replace(gap, gap, slice);
    },
  ),
);

// 9. SETTLE-QUESTION fixture (Task 4 review / ledger note): Enter at the
// END of a heading. Real PM's `splitBlock` computes `typesAfter` from the
// heading's *parent* content model when splitting at the heading's own
// end, giving a trailing PARAGRAPH (not a second heading) — see
// `splitTypesAfter` above. This is exactly what `crates/treapwriter-pm-bridge`'s
// `elide_last` rule (steps.rs) must match; see the crate README / task
// report for which way this landed.
fixtures.push(
  makeFixture(
    "09_enter_at_end_of_heading",
    {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Title" }] },
        { type: "paragraph", content: [{ type: "text", text: "Body text" }] },
      ],
    },
    1,
    (tr) => {
      const pos = posAfterText(tr.doc, "Title");
      tr.split(pos, 1, splitTypesAfter(tr.doc, pos));
    },
  ),
);

// 10. Resync trigger: wrapIn-shaped `replaceAround` (wrap a paragraph in a
// blockquote). Structurally similar to setBlockType's ReplaceAroundStep
// (insert=1, structure=true, one contentless slice node) but
// gapFrom==from/gapTo==to instead of from+1/to-1 — the bridge's
// `recognize_set_block_type` must reject this shape rather than misapply
// it, so this fixture proves the resync path end-to-end.
fixtures.push(
  makeFixture(
    "10_wrap_in_blockquote_needs_resync",
    {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Quote me" }] }],
    },
    1,
    (tr) => {
      const r = findBlockContentRange(tr.doc, (n) => n.textContent === "Quote me");
      const range = tr.doc.resolve(r.start).blockRange(tr.doc.resolve(r.end));
      tr.wrap(range, [{ type: schema.nodes.blockquote }]);
    },
  ),
);

mkdirSync(OUT_DIR, { recursive: true });
for (const fixture of fixtures) {
  const file = path.join(OUT_DIR, `${fixture.name}.json`);
  writeFileSync(file, JSON.stringify(fixture, null, 2) + "\n");
  console.log(`wrote ${file} (${fixture.steps.length} step(s))`);
}
console.log(`\n${fixtures.length} fixtures written to ${OUT_DIR}`);
