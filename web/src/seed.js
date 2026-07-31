// Demo seed content (Task 12): plants one instance of each widget plugin
// (table/math/image/code) into the editor, right after main.js's own
// scripted-intro `appendAs` calls. Pulled out as a standalone, editor-only,
// DOM-free function (no `view`, no `document`) specifically so it can be
// exercised directly against the real mock editor in a node test
// (test/seed.test.mjs) -- main.js itself can't be imported that way (its own
// top-level code touches `document` unconditionally), so this is the one
// piece of the demo's startup sequence that IS independently verifiable.
//
// `helpers` is dependency-injected (rather than importing table-ops.js/
// image-widget.js directly here) so the test can wire in the exact same
// functions the production plugins use, making the coupling explicit at the
// call site instead of hidden behind an import.
import { CODE } from './canvas/layout.js';

export function buildSeed(editor, { findFreshTable, emptyCellInsertPos, imageLine }) {
  const AUTHOR = 0; // keep author 0 so this renders unhighlighted, like the rest of the seed

  // --- 1. table: 3x3, first row filled Name/Role/Notes ----------------------
  //
  // Inserted directly at the current doc end with no separator of our own --
  // safe here ONLY because main.js's own preceding appendAs calls already
  // end the doc in a literal '\n' (its last scripted line ends "...\n"), so
  // the table's first cell can never merge into that preceding text (see
  // table-ops.js's `rebuild` doc comment for the "deviation-A" merge risk
  // this sidesteps). This is the exact same unguarded call view.js's own
  // `insertTable(rows, cols)` makes (`editor.insertTable(pos, rows, cols,
  // ...)`, no bridging) -- table-widget.js's toolbar button already relies
  // on the same assumption, so the seed just matches the approved mechanism
  // rather than inventing a different one.
  const tablePos = editor.len();
  editor.insertTable(tablePos, 3, 3, AUTHOR, Date.now());

  // Re-locate the fresh table's real cell entry indices the same
  // backend-agnostic way table-ops.js's own rebuild() does (never assume a
  // fixed arithmetic offset from tablePos -- see findFreshTable's doc
  // comment), then fill row 0 back-to-front so an earlier fill's insertion
  // point is never shifted by a later one (every cell is still empty at
  // this point, so emptyCellInsertPos is valid for all of them regardless
  // of fill order -- same reasoning table-ops.js's own fill loop documents).
  const { tableIdx, model } = findFreshTable(editor, tablePos, 3, 3, 'buildSeed');
  const header = ['Name', 'Role', 'Notes'];
  for (let c = header.length - 1; c >= 0; c--) {
    const cell = model.grid[0][c];
    const at = emptyCellInsertPos(editor, tableIdx + cell.entryIdx);
    editor.applyEdit(at, at, header[c], AUTHOR, Date.now());
  }

  // --- 2-4: math paragraph, image line, CODE block --------------------------
  //
  // Each appended as its own new top-level block with an explicit, always-on
  // leading '\n', hardcoded deliberately rather than routed through
  // toolbar-items.js's insertBlockLine. insertBlockLine derives its
  // leading/trailing separators from `head`'s OWNING block (`blockAt` +
  // `blockContentStart` + that block's own text length) -- correct for an
  // arbitrary, unknown caret position, but it has no notion of "exit the
  // table first": right after the table above, `head`'s owning block is the
  // table's own last (still-empty) CELL entry, and inserting there commits
  // the next block's text AS that cell's content instead of as a new
  // top-level paragraph after the table -- confirmed by direct execution,
  // on both backends, regardless of which mechanism insertBlockLine uses
  // internally to derive the separator (see task-12-report.md for the
  // derivation; toolbar-items.js's own doc comment states this same
  // limitation). seed.js doesn't need a general position-inspecting rule at
  // all here: it has complete, static knowledge of its own build order (every
  // append below always lands right after ordinary, non-table content, at
  // the doc's own end), so hardcoding the one leading '\n' each of these
  // needs is simplest and correct -- it's only the seam right after the
  // table that would ever have disagreed with insertBlockLine's answer.
  let pos = editor.len();
  editor.applyEdit(pos, pos, '\n$$\\frac{a+b}{2} \\cdot x^2 = \\alpha$$', AUTHOR, Date.now());

  pos = editor.len();
  editor.applyEdit(pos, pos, `\n${imageLine}`, AUTHOR, Date.now());

  pos = editor.len();
  const codeLine = "const greet = (name) => 'hi ' + name; // demo";
  editor.applyEdit(pos, pos, `\n${codeLine}`, AUTHOR, Date.now());
  if (typeof editor.setBlockKind === 'function') {
    const codeStart = pos + 1; // past the leading '\n' just inserted above
    editor.setBlockKind(codeStart, codeStart, CODE, AUTHOR, Date.now());
  }

  return editor;
}
