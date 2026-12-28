"""Requirement 6: tables edit like tables."""
from harness import test, eq, run, BASE


def grid(ed):
    return ed.js("""[...document.querySelectorAll('#editor > table tr')].map((tr) =>
      [...tr.children].map((td) => [...td.children].map((p) => p.textContent).join('|')))""")


def toolbar(ed, label):
    ed.page.click(f'.tpw-table-toolbar button:text-is("{label}")')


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
    cells = ed.js("tpw.view.leaves.filter((r) => r.depth > 0).map((r) => r.start)")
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
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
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
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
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
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
    boxes = ed.js("""(() => {
      const bar = document.querySelector('.tpw-table-toolbar').getBoundingClientRect();
      const texts = [...document.querySelectorAll('#editor p, #editor li, #editor h1, #editor h2, #editor blockquote, #editor pre')]
        .map((e) => e.getBoundingClientRect()).filter((r) => r.height > 0);
      const hit = texts.filter((r) => r.left < bar.right && r.right > bar.left && r.top < bar.bottom && r.bottom > bar.top);
      return { hit: hit.length, editable: document.querySelector('.tpw-table-toolbar').getAttribute('contenteditable') };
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
      const col = document.querySelector('#editor > p').getBoundingClientRect();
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



# --- table UX: cell selection, merge and split, context menu, resizing ---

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


def col_widths(ed):
    return ed.js("[...document.querySelector('#editor > table').querySelectorAll('col')].map((c) => c.getBoundingClientRect().width)")


def table_attrs(ed):
    return ed.js("(() => { const n = tpw.view.leaves.find((r) => r.text === 'Name'); return tpw.editor.tableAt(n.start).attrs; })()")


def copy(ed, kind='copy'):
    return ed.js("""(kind) => {
      const dt = new DataTransfer();
      document.getElementById('editor').dispatchEvent(new ClipboardEvent(kind, { clipboardData: dt, bubbles: true, cancelable: true }));
      return { text: dt.getData('text/plain'), html: dt.getData('text/html') };
    }""", kind)


@test
def shift_arrows_select_a_rectangle_of_cells(ed):
    ed.open()
    fill(ed)
    ed.caret('Name', 2)
    ed.press('Shift+ArrowRight')
    eq(selected(ed), [], 'inside the cell text, Shift+Right selects text')
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowRight')
    eq(selected(ed), ['Name', 'Role'], 'past the end of the cell it selects cells')
    assert cellsel_on(ed)
    ed.press('Shift+ArrowDown')
    eq(selected(ed), ['Name', 'Role', 'b1', 'b2'])
    ed.press('Shift+ArrowLeft')
    eq(selected(ed), ['Name', 'b1'])
    ed.press('Shift+ArrowRight')
    shadow = ed.js("getComputedStyle(document.querySelector('#editor td.tpw-cell-selected')).boxShadow")
    assert shadow != 'none', 'selected cells are tinted'
    # Delete empties the cells and keeps them selected.
    ed.press('Backspace')
    eq(grid(ed), [['', '', 'Notes'], ['', '', 'b3'], ['c1', 'c2', 'c3']])
    eq(len(selected(ed)), 4)
    ed.press('Mod+z')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']], 'one undo step')
    # A plain arrow ends the cell selection with a caret in the head cell.
    ed.caret('Name', None)
    ed.press('Shift+ArrowDown')
    eq(selected(ed), ['Name', 'b1'])
    ed.press('ArrowRight')
    eq(selected(ed), [])
    assert not cellsel_on(ed)
    b1 = ed.leaf('b1')
    eq(ed.sel(), {'anchor': b1['start'] + 2, 'head': b1['start'] + 2})
    eq(ed.dom_sel(), ed.sel())
    # Select all replaces a cell selection, tint included.
    ed.press('Shift+ArrowDown')
    eq(selected(ed), ['b1', 'c1'])
    ed.press('Mod+a')
    eq(selected(ed), [])
    assert not cellsel_on(ed)


@test
def drag_selects_cells_and_typing_replaces_the_anchor_cell(ed):
    ed.open()
    fill(ed)
    m = ed.page.mouse
    m.move(*cell_center(ed, 'Role'))
    m.down()
    m.move(*cell_center(ed, 'b3'), steps=6)
    m.up()
    eq(selected(ed), ['Role', 'Notes', 'b2', 'b3'])
    eq(ed.js("document.getSelection().toString().length > 0"), True, 'the DOM selection covers the cells')
    ed.type('Z')
    eq(grid(ed), [['Name', 'Z', 'Notes'], ['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']])
    eq(selected(ed), [])
    z = ed.leaf('Z')
    eq(ed.sel(), {'anchor': z['start'] + 1, 'head': z['start'] + 1})
    eq(ed.dom_sel(), ed.sel())
    # A click ends a cell selection.
    m.move(*cell_center(ed, 'Name'))
    m.down()
    m.move(*cell_center(ed, 'b1'), steps=4)
    m.up()
    eq(selected(ed), ['Name', 'b1'])
    ed.page.click('#editor h1')
    eq(selected(ed), [])
    assert not cellsel_on(ed)


@test
def copy_and_cut_take_just_the_selected_cells(ed):
    ed.open()
    fill(ed)
    ed.caret('b2', None)
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowDown')
    eq(selected(ed), ['b2', 'b3', 'c2', 'c3'])
    out = copy(ed)
    eq(out['text'], 'b2\tb3\nc2\tc3')
    assert '<table' in out['html'] and 'c3' in out['html'], out['html']
    assert 'Name' not in out['html'] and 'b1' not in out['html'], out['html']
    out = copy(ed, 'cut')
    eq(out['text'], 'b2\tb3\nc2\tc3')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', '', ''], ['c1', '', '']])
    # Mod+B over a cell selection formats every selected cell.
    ed.press('Mod+z')
    ed.caret('Name', None)
    ed.press('Shift+ArrowDown')
    ed.press('Mod+b')
    eq(ed.js("[...document.querySelectorAll('#editor > table strong')].map((e) => e.textContent)"), ['Name', 'b1'])
    eq(selected(ed), ['Name', 'b1'], 'the cells stay selected')


@test
def merge_and_split_cells(ed):
    ed.open()
    fill(ed)
    ed.caret('Name', None)
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowDown')
    eq(len(selected(ed)), 4)
    merge = '.tpw-table-toolbar button[data-action="merge"]'
    if ed.backend == 'mock':
        assert ed.page.is_hidden(merge), 'the mock cannot merge, so the bar does not offer it'
        return
    ed.page.wait_for_selector(merge + ':not([hidden])')
    toolbar(ed, 'Merge')
    eq(grid(ed), [['Name|Role|b1|b2', 'Notes'], ['b3'], ['c1', 'c2', 'c3']])
    spans = ed.js("[...document.querySelectorAll('#editor > table td')].map((td) => [td.colSpan, td.rowSpan])")
    eq(spans[0], [2, 2])
    eq(ed.js('tpw.editor.tablesValid()'), True)
    lay = ed.js("""(() => {
      const t = document.querySelector('#editor > table').getBoundingClientRect();
      const tds = [...document.querySelectorAll('#editor > table td')].map((td) => td.getBoundingClientRect());
      return { right: Math.max(...tds.map((r) => r.right)) - t.right, rows: document.querySelectorAll('#editor > table tr').length };
    })()""")
    assert abs(lay['right']) < 1, 'merged cells stay inside the table'
    eq(lay['rows'], 3)
    ed.page.wait_for_selector('.tpw-table-toolbar button[data-action="split"]:not([hidden])')
    toolbar(ed, 'Split')
    eq(grid(ed), [['Name|Role|b1|b2', '', 'Notes'], ['', '', 'b3'], ['c1', 'c2', 'c3']])
    ed.press('Mod+z')
    eq(grid(ed)[0], ['Name|Role|b1|b2', 'Notes'])
    ed.press('Mod+z')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'b2', 'b3'], ['c1', 'c2', 'c3']])


@test
def context_menu_offers_the_table_ops(ed):
    ed.open()
    fill(ed)
    x, y = cell_center(ed, 'b2')
    ed.page.mouse.click(x, y, button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    labels = ed.js("[...document.querySelectorAll('.tpw-table-menu button')].map((b) => b.textContent)")
    want = ['Insert row above', 'Insert row below', 'Insert column left', 'Insert column right',
            'Insert paragraph above', 'Insert paragraph below', 'Delete row', 'Delete column', 'Delete table']
    if ed.backend == 'wasm':
        want += ['Merge cells', 'Split cell']
    eq(labels, want + ['Header row', 'Make column wider', 'Make column narrower'])
    menu = ed.js("document.querySelector('.tpw-table-menu').getBoundingClientRect().toJSON()")
    top = y if y + menu['height'] <= 900 else y - menu['height']
    assert abs(menu['left'] - x) < 2 and abs(menu['top'] - top) < 2, (menu, x, y)
    ed.page.click('.tpw-table-menu button:text-is("Insert row below")')
    assert ed.page.is_hidden('.tpw-table-menu')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'b2', 'b3'], ['', '', ''], ['c1', 'c2', 'c3']])
    eq(ed.js("document.activeElement.id"), 'editor')
    # Escape closes it without acting.
    ed.page.mouse.click(x, y, button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    ed.press('Escape')
    assert ed.page.is_hidden('.tpw-table-menu')
    eq(len(grid(ed)), 4)
    # A right click inside a cell selection keeps it, and the deletes take
    # every row it covers.
    ed.caret('b1', None)
    ed.press('Shift+ArrowDown')
    eq(selected(ed), ['b1', ''])
    ed.page.mouse.click(*cell_center(ed, 'b1'), button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    eq(selected(ed), ['b1', ''])
    ed.page.click('.tpw-table-menu button:text-is("Delete rows")')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['c1', 'c2', 'c3']])
    ed.press('Mod+z')
    eq(len(grid(ed)), 4, 'both rows come back with one undo')


@test
def the_toolbar_follows_a_caret_the_menu_moved(ed):
    ed.open()
    fill(ed)
    ed.caret('b1', None)
    ed.press('Shift+ArrowDown')
    ed.press('Mod+b')
    pressed = "document.querySelector('[data-cmd=bold]').getAttribute('aria-pressed')"
    eq(ed.js(pressed), 'true')
    ed.page.mouse.click(*cell_center(ed, 'b3'), button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    ed.page.wait_for_timeout(50)
    eq(ed.js(pressed), 'false')


@test
def reading_the_selection_early_does_not_hide_the_move(ed):
    ed.open()
    ed.caret('Treapwriter DOM view', 3)
    ed.press('Mod+b')
    out = ed.js("""(async () => {
      const { view } = tpw;
      const seen = [];
      const orig = view.onSelectionChange;
      view.onSelectionChange = (s) => { seen.push(s.head); return orig.call(view, s); };
      const to = view.leaves[1].start + 2;
      const p = view.posToDom(to);
      document.getSelection().setBaseAndExtent(p.node, p.offset, p.node, p.offset);
      const early = view.getSelection().head;
      await new Promise((r) => setTimeout(r, 50));
      return { early: early === to, seen: seen.length > 0 && seen.every((h) => h === to), held: view.stickyMarks };
    })()""")
    eq(out, {'early': True, 'seen': True, 'held': None})


@test(backends=['wasm'])
def a_click_in_the_middle_of_a_merged_cell_puts_the_caret_there(ed):
    ed.open()
    ed.js("tpw.ed.setHTML('<p>above</p><table><tr><td colspan=2>Region and town</td></tr><tr><td>one</td><td>two</td></tr></table>')")
    x, middle, below = ed.js("""(() => {
      const [wide, one] = [...document.querySelectorAll('#editor td')].map((c) => c.getBoundingClientRect());
      return [one.right, wide.top + wide.height / 2, one.top + one.height / 2];
    })()""")
    # On the border of the cells below there is something to drag, and none above.
    ed.page.mouse.move(x - 60, below)
    ed.page.mouse.move(x, below)
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    ed.page.mouse.move(x, middle)
    eq(ed.js("document.querySelector('.tpw-col-handle').hidden"), True)
    ed.page.mouse.click(x, middle)
    ed.type('!')
    text = ed.js("document.querySelector('#editor td').textContent")
    assert '!' in text, text


@test
def dragging_a_column_border_resizes_columns(ed):
    ed.open()
    before = col_widths(ed)
    edge = ed.js("""(() => {
      const td = document.querySelector('#editor > table td').getBoundingClientRect();
      return [td.right, td.top + td.height / 2];
    })()""")
    m = ed.page.mouse
    m.move(edge[0] - 1, edge[1])
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    m.down()
    m.move(edge[0] + 40, edge[1], steps=3)
    m.move(edge[0] + 80, edge[1], steps=3)
    m.up()
    after = col_widths(ed)
    assert abs((after[0] - before[0]) - 80) < 3, (before, after)
    assert abs((before[1] - after[1]) - 80) < 3, (before, after)
    assert abs(after[2] - before[2]) < 1, (before, after)
    ws = [int(w) for w in table_attrs(ed)['colwidths'].split(',')]
    eq(len(ws), 3)
    eq(ed.js("document.querySelectorAll('#editor > table col').length"), 3)
    # One undo step, and redo brings it back.
    ed.press('Mod+z')
    eq(table_attrs(ed).get('colwidths'), None)
    assert max(col_widths(ed)) - min(col_widths(ed)) < 1
    ed.press('Mod+Shift+z')
    assert abs(col_widths(ed)[0] - after[0]) < 1
    # The widths survive edits and re-renders elsewhere.
    ed.caret('Numbered', 3)
    ed.type('xyz')
    ed.js("tpw.view.rows.forEach((r) => { r.sig = ''; }); tpw.view.refresh()")
    assert abs(col_widths(ed)[0] - after[0]) < 1


@test
def a_right_to_left_table_starts_at_the_right(ed):
    ed.open()
    fill(ed)
    ed.js("""() => {
      const { view, editor } = tpw;
      const at = editor.tableAt(view.leaves.find((l) => l.text === 'b2').start).index;
      view.applyUntracked((e, ctx) => e.setBlockAttrAt(at, 'dir', 'rtl', ctx.author, ctx.now()));
    }""")
    xs = [cell_center(ed, t)[0] for t in ('b1', 'b2', 'b3')]
    assert xs[0] > xs[1] > xs[2], xs
    # What is in a cell has a direction of its own.
    eq(ed.js("getComputedStyle([...document.querySelectorAll('#editor td p')].find((p) => p.textContent === 'b1')).direction"), 'ltr')
    # Shift and an arrow go to the cell on that side.
    ed.caret('b2', 2)
    ed.press('Shift+ArrowRight')
    eq(selected(ed), ['b1', 'b2'])
    ed.press('Shift+ArrowLeft')
    ed.press('Shift+ArrowLeft')
    eq(selected(ed), ['b2', 'b3'])
    # A border follows the pointer.
    before = col_widths(ed)
    x, y = ed.js("""(() => {
      const td = [...document.querySelectorAll('#editor td')].find((td) => td.textContent === 'b1').getBoundingClientRect();
      return [td.left, td.top + td.height / 2];
    })()""")
    m = ed.page.mouse
    m.move(x + 1, y)
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    m.down()
    m.move(x - 30, y, steps=3)
    m.move(x - 60, y, steps=3)
    m.up()
    after = col_widths(ed)
    assert abs((after[0] - before[0]) - 60) < 3 and abs((before[1] - after[1]) - 60) < 3, (before, after)
    # A column goes in on the side that is asked for.
    ed.caret('b2', 1)
    for label, want in (('Insert column left', ['b1', 'b2', '', 'b3']), ('Insert column right', ['b1', '', 'b2', '', 'b3'])):
        ed.page.mouse.click(*cell_center(ed, 'b2'), button='right')
        ed.page.click(f'.tpw-table-menu button:text-is("{label}")')
        eq(grid(ed)[1], want)


@test
def shift_and_an_arrow_leave_a_cell_where_its_text_ends(ed):
    ed.open()
    fill(ed)
    ed.caret('b2', 2)
    ed.press('Backspace')
    ed.press('Backspace')
    ed.type('\u05e9\u05dc\u05d5\u05dd')
    ed.press('Shift+ArrowLeft')
    eq(selected(ed), ['b1', '\u05e9\u05dc\u05d5\u05dd'], 'Hebrew ends on the left')
    ed.caret('\u05e9\u05dc\u05d5\u05dd', 0)
    ed.press('Shift+ArrowRight')
    eq(selected(ed), ['\u05e9\u05dc\u05d5\u05dd', 'b3'])


@test
def header_row_toggles_from_the_toolbar(ed):
    ed.open()
    ed.caret('Role', 1)
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
    toolbar(ed, 'Header')
    eq(table_attrs(ed).get('headerrow'), 'true')
    eq(ed.js("document.querySelector('#editor > table').dataset.headerRow"), 'true')
    eq(ed.js("getComputedStyle(document.querySelector('#editor > table td')).fontWeight"), '600')
    eq(ed.js("document.querySelector('.tpw-table-toolbar button[data-action=header]').getAttribute('aria-pressed')"), 'true')
    ed.press('Mod+z')
    eq(ed.js("document.querySelector('#editor > table').dataset.headerRow ?? null"), None)


@test
def toolbar_never_covers_cells_or_text(ed):
    ed.open()
    fill(ed)
    ed.caret('Name', None)
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowDown')
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
    hits = ed.js("""(() => {
      const bar = document.querySelector('.tpw-table-toolbar').getBoundingClientRect();
      const els = [...document.querySelectorAll('#editor td, #editor p, #editor li, #editor h1, #editor h2, #editor blockquote, #editor pre')];
      const over = els.map((e) => e.getBoundingClientRect())
        .filter((r) => r.height > 0 && r.left < bar.right && r.right > bar.left && r.top < bar.bottom && r.bottom > bar.top);
      return { over: over.length, height: bar.height };
    })()""")
    eq(hits['over'], 0, 'the bar overlaps no cell and no text')
    assert hits['height'] < 34, 'the bar stays one line, inside the margin above the table'


@test
def column_widths_survive_virtualization(ed):
    ed.open()
    ed.page.click('#big-btn')
    ed.page.wait_for_function('window.tpw.bigLoadMs', timeout=60000)
    ed.js("""(() => {
      const v = tpw.view, first = v.leaves[0];
      v.setSelection(first.start + first.len);
      v.insertTable(2, 2);
      const g = tpw.editor.tableAt(v.getSelection().head);
      tpw.editor.tableSetColumnWidths(g.cells[0].pos, [300, 100], 1, 0);
      v.refresh();
    })()""")
    ratio = "(() => { const c = [...document.querySelectorAll('#editor table col')].map((c) => c.getBoundingClientRect().width); return c.length ? c[0] / c[1] : null; })()"
    assert abs(ed.js(ratio) - 3) < 0.05, ed.js(ratio)
    ed.js("tpw.view.setSelection(tpw.editor.len())")
    ed.js("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")
    eq(ed.js("document.querySelectorAll('#editor table').length"), 0, 'the table is virtualized away')
    ed.js("document.getElementById('scroller').scrollTop = 0")
    ed.page.wait_for_function("document.querySelectorAll('#editor table').length === 1")
    assert abs(ed.js(ratio) - 3) < 0.05, ed.js(ratio)


# --- moving through a table with the keyboard ---

def lay_out(ed, cells, above='above', below='below', merge=None):
    """The document `above`, a table of `cells`, `below`. `merge` is
    [row, col, last row, last col]. No line above or below for None."""
    ed.open()
    ed.js("""async ({ cells, above, below, merge }) => {
      const { editor: e, view: v } = tpw;
      const { insertTableAt, insertText } = await import('./src/dom/commands.js');
      const ctx = { editor: e, index: v.index, author: 0, now: () => 0 };
      const leaves = () => v.index.rowsBetween(0, e.blockCount()).filter((r) => r.leaf);
      const newline = v.model === 'newline';
      e.load('x\\n' + (below ?? ''), 0);
      insertTableAt(ctx, leaves()[0].start, cells.length, cells[0].length);
      cells.flat().forEach((t, i) => t && insertText(ctx, leaves()[1 + i].start, leaves()[1 + i].start, t));
      const drop = (n) => {
        const r = leaves()[n];
        if (newline) e.applyEdit(r.start - 1, r.start + r.len, '', 0, 0);
        else e.applyEdit(r.start - 1, r.start + r.len + 1, '', 0, 0);
      };
      const n = cells.flat().length;
      drop(n + 1);
      if (below === null) drop(n + 1);
      if (merge) e.tableMergeCells(leaves()[1].start, ...merge, 0, 0);
      if (above === null) drop(0);
      else {
        insertText(ctx, leaves()[0].start, leaves()[0].start + 1, above);
      }
      e.clearHistory();
      v.refresh();
      v.focus();
    }""", {'cells': cells, 'above': above, 'below': below, 'merge': merge})


def at(ed):
    """[text of the block the caret is in, offset in it]"""
    return ed.js("""(() => {
      const s = tpw.view.getSelection();
      const r = tpw.view.index.leafAt(s.head);
      return s.anchor === s.head ? [r.text, s.head - r.start] : [r.text, 'range'];
    })()""")


def walk(ed, key, times):
    out = []
    for _ in range(times):
        ed.press(key)
        out.append(at(ed))
    eq(ed.dom_sel(), ed.sel())
    return out


SMILE = '\U0001F600'


@test
def up_and_down_stay_in_the_column(ed):
    lay_out(ed, [['a1', 'b1', 'c1'], ['a2', f'{SMILE}{SMILE}', 'c2'], ['a3', '', 'c3']], below='below the table is a line')
    ed.caret('b1', 1)
    down = walk(ed, 'ArrowDown', 3)
    # One digit wide lands beside the first emoji, never inside it.
    assert down[0][0] == f'{SMILE}{SMILE}' and down[0][1] in (0, 2), down
    eq(down[1], ['', 0])
    text, off = down[2]
    eq(text, 'below the table is a line')
    assert off > 10, f'the caret keeps its x below the table: {off}'
    up = walk(ed, 'ArrowUp', 4)
    eq(up, [['', 0], down[0], ['b1', 1], ['above', 5]])
    # A selection moves from the side the arrow points to.
    ed.press('ArrowDown')
    ed.press('Tab')
    eq(at(ed)[1], 'range')
    ed.press('ArrowDown')
    assert at(ed)[1] != 'range' and at(ed)[0] in ('a2', f'{SMILE}{SMILE}', 'c2'), at(ed)


@test
def entering_a_table_keeps_the_column(ed):
    lay_out(ed, [['a1', 'b1', 'c1'], ['a2', 'b2', 'c2']], above='word ' * 24, below='word ' * 24)
    for col in 'abc':
        x, _ = cell_center(ed, f'{col}1')
        for key, nth, row in (('ArrowDown', 0, 1), ('ArrowUp', 1, 2)):
            ed.js("""([x, nth]) => {
              const r = tpw.view.leaves.filter((l) => l.text.startsWith('word'))[nth];
              const box = r.el.getBoundingClientRect();
              const p = document.caretRangeFromPoint(x, nth ? box.top + 8 : box.bottom - 8);
              tpw.view.focus();
              tpw.view.setCaret(tpw.view.domToPos(p.startContainer, p.startOffset));
            }""", [x - 200 if col == 'c' else x, nth])
            ed.press(key)
            want = {'a': 'a', 'b': 'b', 'c': 'b'}[col]
            got = at(ed)[0]
            assert got == f'{want}{row}' or col == 'c' and got == f'c{row}', (col, key, got)


@test
def up_and_down_go_line_by_line_inside_a_cell(ed):
    text = 'one\u2028\u2028two\u2028'
    lay_out(ed, [['a1', text, 'c1'], ['a2', 'b2', 'c2']])
    ed.caret('one', 1)
    down = walk(ed, 'ArrowDown', 4)
    eq(down[:3], [[text, 4], [text, 6], [text, 9]], 'an empty line is a line too')
    eq(down[3][0], 'b2')
    up = walk(ed, 'ArrowUp', 5)
    eq([t for t, _ in up], [text] * 4 + ['above'])
    eq(up[0], [text, 9])


@test(backends=['wasm'])
def up_and_down_through_merged_cells(ed):
    # a1 b1 c1 / a2 [b2 over two columns and two rows] / a3 / a4 b4 c4
    lay_out(ed, [[f'{c}{r}' for c in 'abc'] for r in range(1, 5)], merge=[1, 1, 2, 2])
    ed.caret('c1', 1)
    down = walk(ed, 'ArrowDown', 1)
    eq(down[0][0][:1], 'b', 'into the merged cell')
    inside = [t for t, _ in walk(ed, 'ArrowDown', 4)]
    eq(inside[-1], 'c4', 'out of it in the column the caret came from')
    ed.press('ArrowUp')
    assert at(ed)[0] in ('b2', 'c2', 'b3', 'c3'), at(ed)
    ed.caret('a2', 1)
    eq([t for t, _ in walk(ed, 'ArrowDown', 2)], ['a3', 'a4'])


@test
def one_arrow_crosses_a_table_edge(ed):
    lay_out(ed, [['a1', 'b1'], ['a2', f'b{SMILE}']])
    ed.caret(f'b{SMILE}', 1)
    eq(walk(ed, 'ArrowRight', 2), [[f'b{SMILE}', 3], ['below', 0]])
    eq(walk(ed, 'ArrowLeft', 2), [[f'b{SMILE}', 3], [f'b{SMILE}', 1]])
    ed.caret('a1', 0)
    eq(walk(ed, 'ArrowLeft', 1), [['above', 5]])
    eq(walk(ed, 'ArrowRight', 4), [['a1', 0], ['a1', 1], ['a1', 2], ['b1', 0]])


@test
def releasing_a_drag_over_text_keeps_the_cells(ed):
    ed.open()
    fill(ed)
    m = ed.page.mouse
    m.move(*cell_center(ed, 'Name'))
    m.down()
    box = ed.js("[...document.querySelectorAll('#editor td')][1].getBoundingClientRect().toJSON()")
    m.move(box['left'] + box['width'] * 0.1, box['top'] + box['height'] / 2, steps=5)
    m.up()
    ed.page.wait_for_timeout(50)
    eq(selected(ed), ['Name', 'Role'])
    if ed.backend == 'wasm':
        toolbar(ed, 'Merge')
        eq(grid(ed)[0], ['Name|Role', 'Notes'])
        ed.press('Mod+z')
    else:
        eq(ed.page.is_hidden('.tpw-table-toolbar button:text-is("Merge")'), True)
    # Pressing elsewhere ends it, and the bar no longer offers to merge.
    m.move(*cell_center(ed, 'b1'))
    m.down()
    eq(selected(ed), [])
    assert ed.page.is_hidden('.tpw-table-toolbar button:text-is("Merge")')
    m.up()


@test(backends=['wasm'])
def enter_above_a_pasted_first_table(ed):
    # In the mock no line fits in front of a table on the first one.
    ed.open()
    ed.press('Mod+a')
    ed.js("""() => {
      tpw.view.focus();
      tpw.view.setSelection(0, tpw.editor.len());
      const dt = new DataTransfer();
      dt.setData('text/html', '<table><tr><td colspan="2">a1</td></tr><tr><td>a2</td><td>b2</td></tr></table>');
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    eq(ed.texts()[:3], ['a1', 'a2', 'b2'])
    before = ed.texts()
    ed.caret('a1', 0)
    ed.press('Enter')
    eq(ed.texts(), [''] + before)
    eq([ed.leaves()[0][2], at(ed)], [0, ['', 0]])
    eq(ed.dom_sel(), ed.sel())
    # Delete does not take away the only place for a caret up there.
    ed.press('Delete')
    ed.press('Backspace')
    eq(ed.texts(), [''] + before)
    ed.type('Title')
    eq(ed.texts(), ['Title'] + before)
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(ed.texts(), before)


@test
def down_from_a_table_that_ends_the_document_adds_a_line(ed):
    lay_out(ed, [['a1', 'b1'], ['a2', 'b2']], below=None)
    eq(ed.texts(), ['above', 'a1', 'b1', 'a2', 'b2'])
    ed.caret('a1', 1)
    ed.press('ArrowDown')
    eq(len(ed.texts()), 5, 'not from another row')
    ed.press('ArrowDown')
    eq([ed.texts()[-1], ed.leaves()[-1][2], at(ed)], ['', 0, ['', 0]])
    ed.type('after')
    eq(ed.texts(), ['above', 'a1', 'b1', 'a2', 'b2', 'after'])


@test
def the_menu_adds_paragraphs_beside_the_table(ed):
    lay_out(ed, [['a1', 'b1'], ['a2', 'b2']])
    for label, typed in (('Insert paragraph above', 'over'), ('Insert paragraph below', 'under')):
        ed.page.mouse.click(*cell_center(ed, 'b2'), button='right')
        ed.page.click(f'.tpw-table-menu button:text-is("{label}")')
        ed.type(typed)
    eq(ed.texts(), ['above', 'over', 'a1', 'b1', 'a2', 'b2', 'under', 'below'])
    for _ in range(4):
        ed.press('Mod+z')
    eq(ed.texts(), ['above', 'a1', 'b1', 'a2', 'b2', 'below'])


def host_types_above(ed):
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(tpw.view.leaves[0].start, tpw.view.leaves[0].start, 'H'.repeat(40), 9, Date.now(), 0))")


@test
def the_menu_acts_on_its_table_after_someone_else_edited(ed):
    for label, want in (
        ('Insert paragraph above', ['above', '', 'a1', 'b1', 'a2', 'b2', 'below']),
        ('Insert paragraph below', ['above', 'a1', 'b1', 'a2', 'b2', '', 'below']),
        ('Delete row', ['above', 'a1', 'b1', 'below']),
    ):
        lay_out(ed, [['a1', 'b1'], ['a2', 'b2']])
        ed.page.mouse.click(*cell_center(ed, 'b2'), button='right')
        ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
        host_types_above(ed)
        ed.page.click(f'.tpw-table-menu button:text-is("{label}")')
        eq([t.replace('H', '') for t in ed.texts()], want, label)


@test(backends=['wasm'])
def the_menu_does_nothing_once_its_table_is_gone(ed):
    lay_out(ed, [['a1', 'b1'], ['a2', 'b2']])
    ed.page.mouse.click(*cell_center(ed, 'b2'), button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    ed.js("tpw.view.applyUntracked((e) => e.tableDelete(tpw.view.leaves[1].start, 9, Date.now()))")
    if ed.page.is_visible('.tpw-table-menu'):
        ed.page.click('.tpw-table-menu button:text-is("Insert paragraph below")')
    eq(ed.texts(), ['above', 'below'])


@test
def a_column_drag_lands_after_someone_else_edited(ed):
    ed.open()
    before = col_widths(ed)
    edge = ed.js("""(() => {
      const td = document.querySelector('#editor > table td').getBoundingClientRect();
      return [td.right, td.top + td.height / 2];
    })()""")
    m = ed.page.mouse
    m.move(edge[0] - 1, edge[1])
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    m.down()
    m.move(edge[0] + 40, edge[1], steps=3)
    host_types_above(ed)
    m.move(edge[0] + 80, edge[1], steps=3)
    m.up()
    ws = [int(w) for w in table_attrs(ed).get('colwidths', '0').split(',')]
    eq(len(ws), 3, 'the widths are stored')
    assert abs(ws[0] - before[0] - 80) < 3, (before, ws)


# --- collaboration (dom-collab.html, in-page hub) ---

def open_collab(ed):
    q = 'backend=mock&latency=50' if ed.backend == 'mock' else 'latency=50'
    ed.page.goto(f'{BASE}/dom-collab.html?{q}')
    ed.page.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    ed.page.wait_for_function('tpwc.converged()', timeout=10000)
    return ed.page


def cell_leaf(p, client, text):
    row = p.evaluate("""(a) => {
      const r = tpwc.clients.get(a.client).view.leaves.find((r) => r.text === a.text);
      return r ? { start: r.start, len: r.len } : null;
    }""", {'client': client, 'text': text})
    assert row, f'{client}: no leaf {text!r}'
    return row


# The mock's collab carries text but not table registrations, so a table one
# mock peer inserts is plain lines at the other: wasm only.
@test(backends=['wasm'])
def remote_edits_keep_cell_selection_and_caret(ed):
    p = open_collab(ed)
    # Alice adds a 3x3 table holding a1..c3 at the end of her first paragraph.
    p.evaluate("""(() => {
      const c = tpwc.clients.get('alice'), v = c.view, first = v.leaves[0];
      v.focus();
      v.setSelection(first.start + first.len);
      v.insertTable(3, 3);
      const e = c.editor, g = e.tableAt(v.getSelection().head);
      for (let i = g.cells.length - 1; i >= 0; i--) {
        const x = g.cells[i];
        e.applyEdit(x.pos, x.pos, 'abc'[x.row] + (x.col + 1), c.author, Date.now(), -1);
      }
      v.refresh();
      c.onLocalChange();
    })()""")
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('bob').view.leaves.some((r) => r.text === 'c3')", timeout=15000)
    # Bob selects a1..b2 with Shift+arrows.
    a1 = cell_leaf(p, 'bob', 'a1')
    p.evaluate("(a) => { const v = tpwc.clients.get('bob').view; v.focus(); v.setSelection(a.pos, a.pos); }", {'pos': a1['start'] + 2})
    p.keyboard.press('Shift+ArrowRight')
    p.keyboard.press('Shift+ArrowDown')
    eq(selected(ed, '#bob-editor'), ['a1', 'a2', 'b1', 'b2'])
    # Alice types into a selected cell and into one outside the selection.
    for text, add in (('c3', '!'), ('b2', 'X')):
        r = cell_leaf(p, 'alice', text)
        p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, a.add)", {'at': r['start'], 'add': add})
    # And adds a row above the table's first row, straight through her core:
    # the page has one DOM selection, which Bob's typing below needs.
    p.evaluate("""(() => {
      const c = tpwc.clients.get('alice'), r = c.view.leaves.find((r) => r.text === 'a1');
      c.editor.tableInsertRow(r.start, 0, false, c.author, Date.now());
      c.view.refresh();
      c.onLocalChange();
    })()""")
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('bob').view.leaves.some((r) => r.text === 'Xb2')", timeout=15000)
    eq(selected(ed, '#bob-editor'), ['a1', 'a2', 'b1', 'Xb2'], 'the same cells stay selected')
    eq(p.evaluate("document.getElementById('bob-editor').classList.contains('tpw-cellsel')"), True)
    eq(p.evaluate("document.querySelectorAll('#bob-editor table tr').length"), 4)
    eq(p.evaluate("document.activeElement.id"), 'bob-editor')
    # Bob's typing still replaces his anchor cell.
    p.keyboard.type('Q')
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('alice').view.leaves.some((r) => r.text === 'Q')", timeout=15000)
    eq(selected(ed, '#bob-editor'), [])
    texts = p.evaluate("tpwc.clients.get('bob').view.leaves.map((r) => r.text)")
    for t in ('Q', 'a2', 'b1', 'Xb2', '!c3'):
        assert t in texts, (t, texts)
    # A caret in a cell stays on its character when a peer types before it.
    c2 = cell_leaf(p, 'bob', 'c2')
    p.evaluate("(a) => { const v = tpwc.clients.get('bob').view; v.focus(); v.setSelection(a.pos, a.pos); }", {'pos': c2['start'] + 1})
    r = cell_leaf(p, 'alice', 'c2')
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, 'YY')", {'at': r['start']})
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.some((r) => r.text === 'YYc2')", timeout=15000)
    c2 = cell_leaf(p, 'bob', 'YYc2')
    eq(p.evaluate("tpwc.clients.get('bob').view.getSelection()"), {'anchor': c2['start'] + 3, 'head': c2['start'] + 3})
    caret = p.evaluate("""(() => {
      const s = document.getSelection();
      return tpwc.clients.get('bob').view.domToPos(s.focusNode, s.focusOffset);
    })()""")
    eq(caret, c2['start'] + 3)
    p.wait_for_function('tpwc.converged()', timeout=15000)


@test(backends=['wasm'])
def a_table_bar_that_does_not_fit_says_so_and_the_wheel_moves_it(ed):
    ed.page.set_viewport_size({'width': 700, 'height': 900})
    ed.page.goto(f'{BASE}/dom-collab.html')
    ed.page.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    ed.js("""(() => { const { view } = [...tpwc.clients.values()][0];
      const l = view.leaves[2]; view.setSelection(l.start, l.start); view.insertTable(2, 3); view.focus(); })()""")
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
    ed.js("window.bar = document.querySelector('.tpw-table-toolbar:not([hidden])')")
    eq(ed.js("[getComputedStyle(bar).maskImage !== 'none', bar.dataset.more]"), [True, 'end'])
    x, y = ed.js("(() => { const r = bar.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")
    ed.page.mouse.move(x, y)
    ed.page.mouse.wheel(0, 60)
    ed.page.wait_for_function("bar.scrollLeft > 0 && bar.dataset.more === 'both'")
    for _ in range(12):
        ed.page.mouse.wheel(0, 200)
    ed.page.wait_for_function("bar.dataset.more === 'start'")
    past = ed.js("""[...bar.querySelectorAll('button:not([hidden])')].at(-1).getBoundingClientRect().right - bar.getBoundingClientRect().right""")
    assert past <= 1, past


if __name__ == '__main__':
    run()
