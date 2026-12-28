"""Requirement 1: every block kind renders as the element a reader expects."""
from harness import test, eq, run


@test
def renders_block_kinds_and_marks(ed):
    ed.open()
    shape = ed.js("""(() => {
      const root = document.getElementById('editor');
      const q = (s) => [...root.querySelectorAll(s)].map((e) => e.textContent);
      return {
        h1: q(':scope > h1'), h2: q(':scope > h2'),
        ul: q(':scope > ul > li'), ol: q(':scope > ol > li'),
        quote: q(':scope > blockquote'), code: q(':scope > pre > code'),
        strong: q('strong'), em: q('em'), u: q('u'), inlineCode: q('p > code'),
        lists: root.querySelectorAll(':scope > ul, :scope > ol').length,
      };
    })()""")
    eq(shape['h1'], ['Treapwriter DOM view'])
    eq(shape['h2'], ['Lists'])
    eq(len(shape['ul']), 2, 'both bullets share one <ul>')
    eq(len(shape['ol']), 2, 'both numbered items share one <ol>')
    eq(shape['lists'], 2)
    assert shape['quote'][0].startswith('A quote line')
    eq(shape['code'], ["const greet = (name) => 'hi ' + name; // demo"])
    eq(shape['strong'], ['bold'])
    eq(shape['em'], ['italic'])
    eq(shape['u'], ['underlined'])
    eq(shape['inlineCode'], ['code'])


@test
def renders_tables_as_real_tables(ed):
    ed.open()
    t = ed.js("""(() => {
      const table = document.querySelector('#editor > table');
      return {
        rows: table.querySelectorAll(':scope > tbody > tr').length,
        cells: [...table.querySelectorAll('td')].map((td) => td.children.length + ':' + td.textContent),
        cols: [...table.querySelectorAll('colgroup > col')].map((c) => c.style.width),
        width: table.getBoundingClientRect().width,
        column: document.querySelector('#editor > p').getBoundingClientRect().width,
      };
    })()""")
    eq(t['rows'], 3)
    eq(t['cells'][:3], ['1:Name', '1:Role', '1:Notes'], 'each cell holds its paragraph')
    eq(len(t['cols']), 3)
    assert all(c.startswith('33.3') for c in t['cols']), t['cols']
    assert abs(t['width'] - t['column']) < 1, 'the colgroup spans the text column'


@test
def renders_atoms_as_non_editable(ed):
    ed.open()
    atoms = ed.js("""[...document.querySelectorAll('#editor [data-tpw-atom]')].map((el) => ({
      type: el.dataset.tpwAtom, editable: el.getAttribute('contenteditable'), tag: el.tagName,
      w: el.getBoundingClientRect().width,
    }))""")
    eq([a['type'] for a in atoms], ['math', 'image'])
    assert all(a['editable'] == 'false' for a in atoms)
    eq(atoms[1]['tag'], 'IMG')
    assert all(a['w'] > 20 for a in atoms), atoms
    frac = ed.js("document.querySelector('.tpw-math .tpw-math-frac') !== null")
    assert frac, 'math renders through the plugin parser'


@test
def dom_text_matches_model(ed):
    ed.open()
    dom = ed.js("""tpw.view.leaves.map((r) => r.atom ? r.text : r.el.textContent.replace(/\\n/g, '\\u2028'))""")
    eq(dom, [t for t in ed.texts()])


# A peer puts text, a paragraph or a table at every position of a document
# with a table. This client has nothing unconfirmed, so its core repairs
# nothing: the view has to draw what is there.
@test(backends=['wasm'])
def draws_every_character_of_a_document_no_client_has_repaired(ed):
    ed.open()
    bad = ed.js("""(() => {
      const { view: v, editor: e } = tpw;
      const build = new e.constructor();
      build.load('top\\nbelow', 0);
      build.insertTable(5, 2, 2, 1, 0);
      ['a1', 'b1', 'a2', 'b2'].forEach((text, i) => {
        const cell = build.blocks(0, build.blockCount()).filter((b) => b.depth === 3)[i];
        build.applyEdit(cell.pos, cell.pos, text, 1, 0);
      });
      const table = build.collabSendable().batch;
      const open = '\\uFDD0', close = '\\uFDD1';
      const inserts = [
        ['Zq', []], [open + 'Zq' + close, []], [open.repeat(4) + 'Zq' + close.repeat(4), [11, 12, 13]],
      ];
      const bad = [];
      for (const [insert, kinds] of inserts) {
        for (let p = 0; p <= build.len(); p++) {
          e.load('top\\nbelow', 0);
          e.collabReceive(table, false, []);
          v.refresh();
          const sections = [{ retain: p }, { replace: { insert, deleted: '', deletedSpans: [] } }, { retain: e.len() - p }];
          v.applyRemote({ author: 9, changes: [
            { replace: { sections: sections.filter((s) => s.retain !== 0) } },
            ...kinds.map((kind, k) => ({ block: { openPos: p + k, kind, prev: 0 } })),
          ] });
          const where = `${kinds.length ? 'table' : insert.length > 2 ? 'paragraph' : 'text'} at ${p}`;
          const want = e.textContent(0, e.len());
          const got = v.root.textContent;
          if (got !== want) bad.push(`${where}: shows ${got}, holds ${want}`);
          const at = [...v.root.querySelectorAll('*')].find((x) => x.tpwRow?.leaf && x.textContent.includes('Zq'));
          const box = at?.getBoundingClientRect();
          if (!box || box.width < 10 || box.height < 10) bad.push(`${where}: no room for it`);
          else {
            const pos = at.tpwRow.start + at.textContent.indexOf('Zq') + 1;
            v.setSelection(pos);
            const s = document.getSelection();
            if (v.sel.head !== pos || !at.contains(s.focusNode)) bad.push(`${where}: caret at ${v.sel.head}, not ${pos}`);
          }
        }
      }
      return bad;
    })()""")
    eq(bad, [])


if __name__ == '__main__':
    run()
