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
    eq(shape['h1'], ['Wordgard DOM view'])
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
        column: document.getElementById('editor').getBoundingClientRect().width,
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
    atoms = ed.js("""[...document.querySelectorAll('#editor [data-wg-atom]')].map((el) => ({
      type: el.dataset.wgAtom, editable: el.getAttribute('contenteditable'), tag: el.tagName,
      w: el.getBoundingClientRect().width,
    }))""")
    eq([a['type'] for a in atoms], ['math', 'image'])
    assert all(a['editable'] == 'false' for a in atoms)
    eq(atoms[1]['tag'], 'IMG')
    assert all(a['w'] > 20 for a in atoms), atoms
    frac = ed.js("document.querySelector('.wg-math .wg-math-frac') !== null")
    assert frac, 'math renders through the plugin parser'


@test
def dom_text_matches_model(ed):
    ed.open()
    dom = ed.js("""wg.view.leaves.map((r) => r.atom ? r.text : r.el.textContent.replace(/\\n/g, '\\u2028'))""")
    eq(dom, [t for t in ed.texts()])


if __name__ == '__main__':
    run()
