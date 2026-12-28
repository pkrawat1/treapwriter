"""Paste that spreads over table cells, undo of a cell selection, the table
menu from the keyboard, and the collab page's table and find UI."""
from harness import test, eq, run, BASE, MOD

FILL = """(() => {
  const v = tpw.view, e = tpw.editor;
  const name = v.leaves.find((r) => r.text === 'Name');
  const g = e.tableAt(name.start);
  for (let i = g.cells.length - 1; i >= 0; i--) {
    const c = g.cells[i];
    if (c.row > 0) e.applyEdit(c.pos, c.pos, 'abc'[c.row] + (c.col + 1), 1, 0);
  }
  v.refresh();
})()"""


def grid(ed, root='#editor'):
    return ed.js(f"""[...document.querySelectorAll('{root} > table tr')].map((tr) =>
      [...tr.children].map((td) => [...td.children].map((p) => p.textContent).join('|')))""")


def fill(ed):
    """Rows two and three of the seed table get b1..b3 and c1..c3."""
    ed.js(FILL)
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']])


def selected(ed, root='#editor'):
    return ed.js(f"[...document.querySelectorAll('{root} td.tpw-cell-selected')].map((td) => td.textContent)")


def cellsel_on(ed):
    return ed.js("document.getElementById('editor').classList.contains('tpw-cellsel')")


def cell_center(ed, text):
    box = ed.js("""(t) => {
      const td = [...document.querySelectorAll('#editor td')].find((td) => td.textContent === t);
      const r = td.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    }""", text)
    return box[0], box[1]


PASTE = """(a) => {
  const dt = new DataTransfer();
  if (a.html) dt.setData('text/html', a.html);
  if (a.text) dt.setData('text/plain', a.text);
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  document.getElementById('editor').dispatchEvent(ev);
}"""


def paste(ed, text='', html=''):
    ed.js(PASTE, {'text': text, 'html': html})


def select_cells(ed, a, b):
    m = ed.page.mouse
    m.move(*cell_center(ed, a))
    m.down()
    m.move(*cell_center(ed, b), steps=6)
    m.up()


def html_table(rows):
    body = ''.join('<tr>' + ''.join(f'<td>{c}</td>' for c in r) + '</tr>' for r in rows)
    return f'<table>{body}</table>'


@test
def tabbed_text_fills_cells_from_the_selection_corner(ed):
    ed.open()
    fill(ed)
    select_cells(ed, 'b2', 'c3')
    paste(ed, text='p\tq\nr\ts')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'p', 'q'], ['c1', 'r', 's']])
    eq(selected(ed), ['p', 'q', 'r', 's'], 'the pasted block stays selected')
    ed.press('Mod+z')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']], 'one undo step')
    eq(selected(ed), ['b2', 'b3', 'c2', 'c3'], 'undo brings the cell selection back')


@test
def paste_grows_the_table(ed):
    ed.open()
    fill(ed)
    select_cells(ed, 'b3', 'c3')
    paste(ed, text='1\t2\t3\n4\t5\t6\n7\t8\t9')
    g = grid(ed)
    eq([len(r) for r in g], [5] * 4, 'two columns and a row were added')
    eq(g[1][2:], ['1', '2', '3'])
    eq(g[3][2:], ['7', '8', '9'])
    ed.press('Mod+z')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']], 'undo removes the added rows and columns')


@test
def one_value_fills_every_selected_cell(ed):
    ed.open()
    fill(ed)
    select_cells(ed, 'b1', 'c2')
    paste(ed, text='x')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['x', 'x', 'b3'], ['x', 'x', 'c3']])
    eq(selected(ed), ['x', 'x', 'x', 'x'])
    ed.press('Mod+z')
    eq(grid(ed)[1:], [['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']])


@test
def html_table_paste_fills_from_the_caret_cell(ed):
    ed.open()
    fill(ed)
    ed.caret('b2', 1)
    paste(ed, html=html_table([['1', '2'], ['3', '4']]), text='1\t2\n3\t4')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', '1', '2'], ['c1', '3', '4']])
    ed.press('Mod+z')
    eq(grid(ed)[1:], [['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']])


@test
def clip_repeats_over_a_larger_selection(ed):
    ed.open()
    fill(ed)
    ed.js("""(() => {
      const e = tpw.editor, at = tpw.view.leaves.find((r) => r.text === 'Name').start;
      e.tableInsertRow(at, 2, true, 1, 0);
      e.tableInsertColumn(at, 2, true, 1, 0);
      const g = e.tableAt(at);
      const last = g.cells.find((c) => c.row === 3 && c.col === 3);
      e.applyEdit(last.pos, last.pos, 'end', 1, 0);
      tpw.view.refresh();
    })()""")
    select_cells(ed, 'Name', 'end')
    eq(len(selected(ed)), 16)
    paste(ed, html=html_table([['1', '2'], ['3', '4']]), text='1\t2\n3\t4')
    eq(grid(ed), [['1', '2', '1', '2'], ['3', '4', '3', '4'], ['1', '2', '1', '2'], ['3', '4', '3', '4']])
    eq(len(selected(ed)), 16, 'the pasted cells stay selected')
    ed.press('Mod+z')
    eq(grid(ed)[1], ['b1', 'b2', 'b3', ''], 'one undo step')


@test(backends=['wasm'])
def grid_over_merged_cells_loses_nothing(ed):
    """Merges are a core feature; the mock has none."""
    ed.open()
    fill(ed)
    ed.js("""(() => {
      tpw.editor.tableMergeCells(tpw.view.leaves.find((r) => r.text === 'b1').start, 1, 0, 1, 1, 1, 0);
      tpw.view.refresh();
    })()""")
    eq(grid(ed)[1], ['b1|b2', 'b3'])
    ed.caret('b1', 0)
    paste(ed, html=html_table([['p', 'q', 'r'], ['s', 't', 'u']]), text='p\tq\tr\ns\tt\tu')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['p', 'q', 'r'], ['s', 't', 'u']])
    ed.press('Mod+z')
    eq(grid(ed)[1], ['b1|b2', 'b3'], 'undo brings the merge back')


@test(backends=['wasm'])
def pasted_spans_are_kept(ed):
    ed.open()
    fill(ed)
    ed.caret('b1', 0)
    paste(ed, html='<table><tr><td colspan="2">wide</td></tr><tr><td>x</td><td>y</td></tr></table>', text='wide\t\nx\ty')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['wide', 'b3'], ['x', 'y', 'c3']])
    eq(ed.js("[...document.querySelectorAll('#editor td')].find((td) => td.textContent === 'wide').colSpan"), 2)


@test
def plain_text_without_tabs_stays_in_the_caret_cell(ed):
    ed.open()
    fill(ed)
    ed.caret('b2', 1)
    paste(ed, text='zz')
    eq(grid(ed)[1], ['b1', 'bzz2', 'b3'])


@test
def prose_with_a_tab_in_it_stays_in_the_caret_cell(ed):
    ed.open()
    fill(ed)
    ed.caret('b2', 2)
    paste(ed, text=' says\none\ttwo\nend')
    rows = grid(ed)
    eq([len(rows), len(rows[0])], [3, 3])
    eq([rows[1][0], rows[1][2]], ['b1', 'b3'])
    for part in ('b2 says', 'one', 'two', 'end'):
        assert part in rows[1][1], rows


@test
def undo_after_clearing_cells_restores_the_cell_selection(ed):
    ed.open()
    fill(ed)
    select_cells(ed, 'b1', 'c2')
    ed.press('Backspace')
    eq(grid(ed)[1:], [['', '', 'b3'], ['', '', 'c3']])
    ed.press('Mod+z')
    eq(grid(ed)[1:], [['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']])
    eq(selected(ed), ['b1', 'b2', 'c1', 'c2'])
    assert cellsel_on(ed)
    ed.press('Mod+Shift+z')
    eq(grid(ed)[1:], [['', '', 'b3'], ['', '', 'c3']])
    eq(selected(ed), ['', '', '', ''])


@test(backends=['wasm'])
def undo_of_a_merge_selects_the_cells_again(ed):
    ed.open()
    fill(ed)
    select_cells(ed, 'b1', 'c2')
    ed.page.click('.tpw-table-toolbar [data-action=merge]')
    eq(len(grid(ed)[1]), 2)
    ed.press('Mod+z')
    eq(grid(ed)[1:], [['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']])
    eq(selected(ed), ['b1', 'b2', 'c1', 'c2'])


def open_menu(ed, text):
    ed.page.mouse.click(*cell_center(ed, text), button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')


@test
def undo_of_a_new_or_deleted_row_or_column_selects_the_cells_again(ed):
    ed.open()
    fill(ed)
    for name in ('row-above', 'row-below', 'col-left', 'col-right', 'delete-row', 'delete-col'):
        # A press on what is selected would drag it in Firefox.
        ed.caret('b3')
        select_cells(ed, 'b1', 'b2')
        ed.page.click(f'.tpw-table-toolbar [data-action={name}]')
        ed.press('Mod+z')
        eq(selected(ed), ['b1', 'b2'], name)


@test
def table_menu_works_from_the_keyboard(ed):
    ed.open()
    fill(ed)
    ed.caret('b2', 1)
    open_menu(ed, 'b2')
    eq(ed.js("document.querySelector('.tpw-table-menu').getAttribute('role')"), 'menu')
    items = ed.js("[...document.querySelectorAll('.tpw-table-menu [role^=menuitem]')].map((b) => b.textContent)")
    assert 'Insert row below' in items
    disabled = ed.js("[...document.querySelectorAll('.tpw-table-menu [aria-disabled=true]')].map((b) => b.textContent)")
    assert 'Split cell' in disabled or ed.backend == 'mock', disabled
    ed.press('ArrowDown')
    eq(ed.js("document.activeElement.textContent"), 'Insert row above')
    ed.press('End')
    last = ed.js("document.activeElement.textContent")
    assert last not in disabled, 'End lands on an enabled item'
    ed.press('Home')
    eq(ed.js("document.activeElement.textContent"), 'Insert row above')
    ed.press('ArrowDown')
    eq(ed.js("document.activeElement.textContent"), 'Insert row below')
    ed.press('Enter')
    assert ed.page.is_hidden('.tpw-table-menu')
    eq(len(grid(ed)), 4, f'Enter ran the item {grid(ed)}')
    eq(ed.js("document.activeElement === document.querySelector('#editor') || document.querySelector('#editor').contains(document.activeElement)"), True)
    # Escape closes the menu and the caret stays in the cell.
    open_menu(ed, 'b2')
    ed.press('ArrowUp')
    ed.press('Escape')
    assert ed.page.is_hidden('.tpw-table-menu')
    ed.type('!')
    eq(grid(ed)[1][1], 'b2!')
    # Space runs an item too; the Menu key opens it from the caret.
    ed.press('ContextMenu')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    eq(ed.js("document.activeElement.closest('.tpw-table-menu') !== null"), True, 'keyboard open takes focus')
    ed.press('ArrowDown')
    ed.press('Space')
    eq(len(grid(ed)), 5)


@test(backends=['wasm'])
def collab_page_has_table_ui_and_find(ed):
    p = ed.page
    p.goto(f'{BASE}/dom-collab.html?latency=50')
    p.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    p.wait_for_function('tpwc.converged()', timeout=10000)
    eq(p.evaluate("document.querySelectorAll('.tpw-table-toolbar').length"), 2)
    eq(p.evaluate("document.querySelectorAll('.tpw-find').length"), 2)
    p.evaluate("(() => { const v = tpwc.clients.get('alice').view; v.focus(); v.insertTable(2, 2); })()")
    p.wait_for_selector('#alice-editor td')
    p.wait_for_selector('.collab-client:first-of-type .tpw-table-toolbar:not([hidden])')
    box = p.evaluate("""(() => {
      const r = document.querySelector('#alice-editor td').getBoundingClientRect();
      return [r.left + 10, r.top + r.height / 2];
    })()""")
    p.mouse.click(*box, button='right')
    p.wait_for_selector('.tpw-table-menu:not([hidden])')
    p.keyboard.press('Escape')
    p.mouse.click(*box)
    p.keyboard.press(f'{MOD}+f')
    p.wait_for_selector('.collab-client:first-of-type .tpw-find:not([hidden])')
    eq(p.evaluate("document.querySelectorAll('.tpw-find:not([hidden])').length"), 1, 'only the focused column opens its bar')


if __name__ == '__main__':
    run()
