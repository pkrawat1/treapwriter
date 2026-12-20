"""Requirement 6: tables edit like tables."""
from harness import test, eq, run


def grid(ed):
    return ed.js("""[...document.querySelectorAll('#editor > table tr')].map((tr) =>
      [...tr.children].map((td) => [...td.children].map((p) => p.textContent).join('|')))""")


def toolbar(ed, label):
    ed.page.click(f'.wg-table-toolbar button:text-is("{label}")')


@test
def typing_in_cells(ed):
    ed.open()
    ed.caret('Name', None)
    ed.type(' and title')
    eq(grid(ed)[0], ['Name and title', 'Role', 'Notes'])
    eq(ed.dom_sel(), ed.sel())


@test
def tab_moves_between_cells(ed):
    ed.open()
    ed.caret('Name', 2)
    ed.press('Tab')
    role = ed.leaf('Role')
    eq(ed.sel(), {'anchor': role['start'], 'head': role['start'] + 4}, 'Tab selects the next cell')
    ed.type('Job')
    ed.press('Tab')
    ed.press('Tab')
    ed.type('A1')
    eq(grid(ed)[:2], [['Name', 'Job', 'Notes'], ['A1', '', '']])
    ed.press('Shift+Tab')
    notes = ed.leaf('Notes')
    eq(ed.sel(), {'anchor': notes['start'], 'head': notes['start'] + 5})
    # Tab in the last cell adds a row.
    ed.caret('', 0, nth=0)
    cells = ed.js("wg.view.leaves.filter((r) => r.depth > 0).map((r) => r.start)")
    ed.select(cells[-1], cells[-1])
    ed.press('Tab')
    eq(len(grid(ed)), 4)
    ed.type('new row')
    eq(grid(ed)[3][0], 'new row')


@test
def enter_in_cell_stays_in_cell(ed):
    ed.open()
    ed.caret('Name', 2)
    ed.press('Enter')
    ed.type('x')
    g = grid(ed)
    eq(len(g), 3, 'no row added')
    eq([len(r) for r in g], [3, 3, 3])
    if ed.backend == 'wasm':
        eq(g[0][0], 'Na|xme', 'the cell holds two paragraphs')
    else:
        eq(g[0][0], 'Na\nxme', 'the mock cell holds one line, so Enter breaks it softly')
    eq(g[0][1], 'Role')


@test
def toolbar_row_and_column_ops(ed):
    ed.open()
    ed.caret('Role', 1)
    ed.page.wait_for_selector('.wg-table-toolbar:not([hidden])')
    toolbar(ed, 'Row below')
    eq(len(grid(ed)), 4)
    eq(grid(ed)[0], ['Name', 'Role', 'Notes'])
    eq(grid(ed)[1], ['', '', ''])
    toolbar(ed, 'Col right')
    eq(len(grid(ed)[0]), 4)
    eq(ed.js("document.querySelectorAll('#editor > table col').length"), 4)
    toolbar(ed, 'Delete col')
    eq(len(grid(ed)[0]), 3)
    toolbar(ed, 'Delete row')
    eq(len(grid(ed)), 3)
    toolbar(ed, 'Col left')
    eq(len(grid(ed)[0]), 4)
    # Every op is one undo step.
    ed.press('Mod+z')
    eq(len(grid(ed)[0]), 3)
    toolbar(ed, 'Delete table')
    eq(ed.js("document.querySelectorAll('#editor table').length"), 0)


@test
def toolbar_ops_keep_marks(ed):
    # The toolbar edits the table in place, so formatting in the cells an op
    # leaves alone survives it, and one undo puts the table back.
    ed.open()
    name = ed.leaf('Name')
    ed.select(name['start'], name['start'] + 4)
    ed.press('Mod+b')
    bold = "[...document.querySelectorAll('#editor > table strong')].map((e) => e.textContent)"
    eq(ed.js(bold), ['Name'])
    ed.caret('Role', 1)
    ed.page.wait_for_selector('.wg-table-toolbar:not([hidden])')
    toolbar(ed, 'Row above')
    toolbar(ed, 'Col left')
    eq([len(r) for r in grid(ed)], [4, 4, 4, 4])
    eq(grid(ed)[1][0], 'Name')
    eq(ed.js(bold), ['Name'], 'bold survives the row and column ops')
    ed.press('Mod+z')
    eq([len(r) for r in grid(ed)], [3, 3, 3, 3])
    ed.press('Mod+z')
    eq(grid(ed)[0], ['Name', 'Role', 'Notes'])
    eq(ed.js(bold), ['Name'])


@test
def toolbar_never_covers_text(ed):
    ed.open()
    ed.caret('Name', 1)
    ed.page.wait_for_selector('.wg-table-toolbar:not([hidden])')
    boxes = ed.js("""(() => {
      const bar = document.querySelector('.wg-table-toolbar').getBoundingClientRect();
      const texts = [...document.querySelectorAll('#editor p, #editor li, #editor h1, #editor h2, #editor blockquote, #editor pre')]
        .map((e) => e.getBoundingClientRect()).filter((r) => r.height > 0);
      const hit = texts.filter((r) => r.left < bar.right && r.right > bar.left && r.top < bar.bottom && r.bottom > bar.top);
      return { hit: hit.length, editable: document.querySelector('.wg-table-toolbar').getAttribute('contenteditable') };
    })()""")
    eq(boxes['hit'], 0, 'the toolbar overlaps no text block')
    eq(boxes['editable'], 'false')
    # Clicking a toolbar button keeps focus and the caret in the document.
    toolbar(ed, 'Row below')
    eq(ed.js("document.activeElement.id"), 'editor')
    ed.type('z')
    assert any(t.startswith('Nz') or t == 'z' for t in ed.texts()), ed.texts()


@test
def table_layout(ed):
    ed.open()
    lay = ed.js("""(() => {
      const t = document.querySelector('#editor > table');
      const col = document.getElementById('editor').getBoundingClientRect();
      const tb = t.getBoundingClientRect();
      const prev = t.previousElementSibling.getBoundingClientRect();
      const next = t.nextElementSibling.getBoundingClientRect();
      const cols = [...t.querySelectorAll('col')].map((c) => c.getBoundingClientRect().width);
      return { left: tb.left - col.left, width: tb.width - col.width, above: tb.top - prev.bottom, below: next.top - tb.bottom,
        position: getComputedStyle(t).position, float: getComputedStyle(t).float, cols };
    })()""")
    eq(round(lay['left']), 0)
    eq(round(lay['width']), 0, 'the table spans the text column')
    assert lay['above'] >= 0 and lay['below'] >= 0, lay
    eq(lay['position'], 'static')
    eq(lay['float'], 'none')
    assert max(lay['cols']) - min(lay['cols']) < 1, lay['cols']


@test
def insert_table_from_toolbar(ed):
    ed.open()
    ed.caret('Numbered', 3)
    n = ed.js("document.querySelectorAll('#editor > table').length")
    ed.page.click('#table-btn')
    eq(ed.js("document.querySelectorAll('#editor > table').length"), n + 1)
    ed.type('cell')
    t = ed.js("""(() => {
      const tables = [...document.querySelectorAll('#editor > table')];
      return tables.map((t) => t.querySelector('td').textContent);
    })()""")
    assert 'cell' in t, t


if __name__ == '__main__':
    run()
