"""Tables of hundreds to thousands of rows: that work in them takes no more
than its share of time, that a letter draws only its own line, and that what
does not fit is told. Times are held to those of a smaller table, so that other
work on the machine does not fail these."""
from harness import test, eq, run

SETUP = r"""() => {
  const html = (rows, cols, more = '') => `<table>${Array.from({ length: rows }, (_, r) =>
    `<tr>${Array.from({ length: cols }, (_, c) => `<td>r${r}c${c}${more}</td>`).join('')}</tr>`).join('')}</table>`;
  const paste = (type, text) => {
    const dt = new DataTransfer();
    dt.setData(type, text);
    tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  };
  const find = () => {
    const { editor } = tpw;
    for (const b of editor.blocks(0, Math.min(10, editor.blockCount()))) {
      const grid = editor.tableAt(b.pos);
      if (grid) return grid;
    }
    return null;
  };
  // A document with one such table, and the caret in the cell given.
  const table = (rows, cols, r = 0, c = 0, more = '') => {
    tpw.editor.load('', 0);
    tpw.view.refresh();
    tpw.view.setMode('edit');
    tpw.view.focus();
    tpw.view.setSelection(tpw.view.index.firstLeaf().start);
    paste('text/html', html(rows, cols, more));
    caret(r, c);
  };
  const cell = (r, c) => {
    const grid = find();
    return grid.cells.find((x) => x.row === r && x.col === c);
  };
  const caret = (r, c) => tpw.view.setSelection(cell(r, c).pos);
  const letter = () => tpw.view.root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'q', bubbles: true, cancelable: true }));
  const frame = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
  window.Long = { html, paste, find, table, cell, caret, letter, frame };
}"""


def ready(ed):
    ed.open()
    ed.js(SETUP)


# Best of three each: a pause of the machine only ever makes one longer.
@test(backends=['wasm'])
def work_on_many_rows_takes_as_long_for_each_as_on_a_few(ed):
    ready(ed)
    out = ed.js(r"""() => {
      const tabs = (rows) => Array.from({ length: rows }, (_, r) => `a${r}\tb${r}\tc${r}`).join('\n');
      const merged = (rows) => `<table>${Array.from({ length: rows }, (_, r) => (r % 2 ? '<tr><td>c</td></tr>'
        : '<tr><td rowspan="2">a</td><td>b</td></tr>')).join('')}</table>`;
      const select = (r) => tpw.view.cells.select(Long.cell(1, 0).pos, Long.cell(r, 1).pos);
      const steps = {
        'paste text': [() => Long.table(2, 2), (n) => Long.paste('text/plain', tabs(n))],
        'paste merged cells': [() => Long.table(2, 2), (n) => Long.paste('text/html', merged(n))],
        'paste over merged cells': [(n) => { Long.table(2, 2); Long.paste('text/html', merged(n)); Long.caret(0, 0); }, (n) => Long.paste('text/plain', tabs(n))],
        'delete rows': [(n) => { Long.table(n, 3); select(n - 2); }, () => tpw.view.tableOp('deleteRow')],
        'empty cells': [(n) => { Long.table(n, 3); select(n - 2); }, () => tpw.view.root.dispatchEvent(
          new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }))],
      };
      const out = {};
      for (const [what, [before, step]] of Object.entries(steps)) {
        out[what] = [200, 1000].map((n) => {
          let best = Infinity;
          for (let i = 0; i < 3; i++) {
            before(n);
            const was = tpw.editor.docHash();
            const t = performance.now();
            step(n);
            best = Math.min(best, performance.now() - t);
            if (tpw.editor.docHash() === was) throw new Error(`${what} did nothing`);
          }
          return +best.toFixed(1);
        });
      }
      return out;
    }""")
    # Five times the rows. Where each reads the whole table it is 25 times
    # the work.
    slow = {what: t for what, t in out.items() if t[1] > 12 * t[0] and t[1] > 150}
    eq(slow, {}, f'all: {out}')


@test
def a_letter_in_a_long_table_reads_and_draws_its_line_only(ed):
    ready(ed)
    rows = 300 if ed.backend == 'wasm' else 30
    out = ed.js(r"""(rows) => {
      Long.table(rows, 4, rows >> 1, 2);
      Long.letter();
      const { editor, root } = tpw.view;
      let read = 0;
      const { blocks, tableAt } = editor;
      editor.blocks = function (a, b) { read += b - a; return blocks.call(this, a, b); };
      editor.tableAt = function (...args) { read += 1e6; return tableAt.apply(this, args); };
      const seen = new MutationObserver(() => {});
      seen.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
      Long.letter();
      const cells = new Set(seen.takeRecords().map((m) => (m.target.nodeType === 1 ? m.target : m.target.parentElement).closest('td')));
      seen.disconnect();
      delete editor.blocks;
      delete editor.tableAt;
      return { few: read < 200, read, cells: cells.size, text: [...cells][0]?.textContent };
    }""", rows)
    eq([out['few'], out['cells'], out['text']], [True, 1, f'qqr{rows // 2}c2'], str(out))


# A table with more columns than fit scrolls sideways, and Chrome put each of
# its cells into the layers one after the other, comparing it to all before.
@test(backends=['wasm'])
def a_letter_in_a_table_that_scrolls_sideways_shows_at_once(ed):
    ready(ed)
    out = ed.js(r"""async () => {
      const out = [];
      for (const rows of [100, 500]) {
        Long.table(rows, 20, 1, 1, ' and some more words');
        await Long.frame();
        await Long.frame();
        let best = Infinity;
        for (let i = 0; i < 3; i++) {
          const t = performance.now();
          Long.letter();
          await Long.frame();
          best = Math.min(best, performance.now() - t);
        }
        out.push(Math.round(best));
      }
      return { out, wide: Boolean(document.querySelector('.tpw-table-wide')) };
    }""")
    assert out['wide'], out
    few, many = out['out']
    assert many < 8 * few, out


@test
def a_line_drawn_by_itself_is_what_drawing_all_makes_of_it(ed):
    ready(ed)
    out = ed.js(r"""() => {
      const { editor, view } = tpw;
      let seed = 7;
      const pick = (n) => (seed = (seed * 48271) % 2147483647) % n;
      let html = '<h2>Head <a href="https://a.example/">link</a></h2><ul><li>one</li><li>two <b>bold</b></li></ul><ol><li>x</li></ol>'
        + '<pre>let a = 1;</pre><p>some <i>words</i> \u05d0\u05d1</p>' + Long.html(4, 3) + '<p>last</p>';
      editor.load('', 0);
      view.refresh();
      view.focus();
      view.setSelection(view.index.firstLeaf().start);
      Long.paste('text/html', html);
      // The rows of what holds blocks keep the text they were read with.
      const state = () => ({ html: view.root.innerHTML, rows: view.rows.map((r) => [r.idx, r.start, r.leaf && r.text]), sel: [view.sel.anchor, view.sel.head] });
      let alone = 0;
      const texts = ['a', ' ', 'word', '\u05d0', '  ', '\ud83d\ude00', '\u2028', 'https://b.example '];
      for (let i = 0; i < 400; i++) {
        const leaves = view.leaves.filter((l) => !l.atom);
        const leaf = leaves[pick(leaves.length)];
        const a = leaf.start + pick(leaf.len + 1);
        const b = Math.min(leaf.start + leaf.len, a + pick(4));
        const what = pick(6);
        const { shapeSeq } = view;
        if (what < 2) editor.applyEdit(a, a, texts[pick(texts.length)], 2, 0);
        else if (what === 2) editor.applyEdit(a, b, '', 2, 0);
        else if (what === 3) editor.applyEdit(a, a, '\n', 2, 0);
        else {
          view.setSelection(a, b);
          if (what === 4) view.toggleMark(1 << pick(3));
          else Long.letter();
        }
        view.refresh();
        if (view.shapeSeq === shapeSeq) alone++;
        const quick = state();
        for (const r of view.rows) r.sig = null;
        view._sync();
        const whole = state();
        for (const key of ['html', 'rows', 'sel']) {
          if (JSON.stringify(quick[key]) !== JSON.stringify(whole[key])) return { step: i, what, key, quick: quick[key], whole: whole[key] };
        }
      }
      return { alone: alone > 100, n: alone };
    }""")
    eq(out.get('alone'), True, str(out)[:1500])


@test
def rows_and_columns_that_do_not_fit_are_told_of(ed):
    ready(ed)
    ed.js("() => { Long.table(2, 60, 1, 58); Long.paste('text/plain', 'a\\tb\\tc\\td\\te\\tf\\tg\\nh\\ti\\tj\\tk\\tl\\tm\\tn'); }")
    said = "[...document.querySelectorAll('.tpw-toast')].filter((t) => !t.hidden).map((t) => t.textContent)"
    eq(ed.js(said), ['The table is full. Columns left out: 2. Paste below the table to keep them all.'])
    eq(ed.js("(() => { const g = Long.find(); return [g.rows.length, g.width]; })()"), [3, 63])


@test(backends=['wasm'])
def a_table_too_long_to_type_in_comes_in_as_several(ed):
    ready(ed)
    ed.js("() => Long.table(4500, 3)")
    out = ed.js("""() => {
      const { editor } = tpw;
      const all = editor.blocks(0, editor.blockCount());
      const sizes = [];
      for (const b of all) if (b.depth === 0) { const g = editor.tableAt(b.pos); if (g) sizes.push(g.rows.length); }
      return { sizes, words: all.filter((b) => b.kind === 0 && /^r\\d+c\\d$/.test(b.text ?? '')).length };
    }""")
    eq(out, {'sizes': [2000, 2000, 500], 'words': 13500})
    ed.js("() => tpw.view.undo()")
    eq(ed.js("() => tpw.editor.blockCount()"), 1)


if __name__ == '__main__':
    run()
