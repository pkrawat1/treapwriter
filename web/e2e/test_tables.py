"""Requirement 6: tables edit like tables."""
from harness import test, eq, run, BASE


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
  const v = wg.view, e = wg.editor;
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
    return ed.js(f"[...document.querySelectorAll('{root} td.wg-cell-selected')].map((td) => td.textContent)")


def cellsel_on(ed):
    return ed.js("document.getElementById('editor').classList.contains('wg-cellsel')")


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
    return ed.js("(() => { const n = wg.view.leaves.find((r) => r.text === 'Name'); return wg.editor.tableAt(n.start).attrs; })()")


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
    shadow = ed.js("getComputedStyle(document.querySelector('#editor td.wg-cell-selected')).boxShadow")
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
    merge = '.wg-table-toolbar button[data-action="merge"]'
    if ed.backend == 'mock':
        assert ed.page.is_hidden(merge), 'the mock cannot merge, so the bar does not offer it'
        return
    ed.page.wait_for_selector(merge + ':not([hidden])')
    toolbar(ed, 'Merge')
    eq(grid(ed), [['Name|Role|b1|b2', 'Notes'], ['b3'], ['c1', 'c2', 'c3']])
    spans = ed.js("[...document.querySelectorAll('#editor > table td')].map((td) => [td.colSpan, td.rowSpan])")
    eq(spans[0], [2, 2])
    eq(ed.js('wg.editor.tablesValid()'), True)
    lay = ed.js("""(() => {
      const t = document.querySelector('#editor > table').getBoundingClientRect();
      const tds = [...document.querySelectorAll('#editor > table td')].map((td) => td.getBoundingClientRect());
      return { right: Math.max(...tds.map((r) => r.right)) - t.right, rows: document.querySelectorAll('#editor > table tr').length };
    })()""")
    assert abs(lay['right']) < 1, 'merged cells stay inside the table'
    eq(lay['rows'], 3)
    ed.page.wait_for_selector('.wg-table-toolbar button[data-action="split"]:not([hidden])')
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
    ed.page.wait_for_selector('.wg-table-menu:not([hidden])')
    labels = ed.js("[...document.querySelectorAll('.wg-table-menu button')].map((b) => b.textContent)")
    want = ['Insert row above', 'Insert row below', 'Insert column left', 'Insert column right',
            'Delete row', 'Delete column', 'Delete table']
    if ed.backend == 'wasm':
        want += ['Merge cells', 'Split cell']
    eq(labels, want + ['Header row'])
    menu = ed.js("document.querySelector('.wg-table-menu').getBoundingClientRect().toJSON()")
    assert abs(menu['left'] - x) < 2 and abs(menu['top'] - y) < 2, (menu, x, y)
    ed.page.click('.wg-table-menu button:text-is("Insert row below")')
    assert ed.page.is_hidden('.wg-table-menu')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['b1', 'b2', 'b3'], ['', '', ''], ['c1', 'c2', 'c3']])
    eq(ed.js("document.activeElement.id"), 'editor')
    # Escape closes it without acting.
    ed.page.mouse.click(x, y, button='right')
    ed.page.wait_for_selector('.wg-table-menu:not([hidden])')
    ed.press('Escape')
    assert ed.page.is_hidden('.wg-table-menu')
    eq(len(grid(ed)), 4)
    # A right click inside a cell selection keeps it, and the deletes take
    # every row it covers.
    ed.caret('b1', None)
    ed.press('Shift+ArrowDown')
    eq(selected(ed), ['b1', ''])
    ed.page.mouse.click(*cell_center(ed, 'b1'), button='right')
    ed.page.wait_for_selector('.wg-table-menu:not([hidden])')
    eq(selected(ed), ['b1', ''])
    ed.page.click('.wg-table-menu button:text-is("Delete rows")')
    eq(grid(ed), [['Name', 'Role', 'Notes'], ['c1', 'c2', 'c3']])
    ed.press('Mod+z')
    eq(len(grid(ed)), 4, 'both rows come back with one undo')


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
    ed.page.wait_for_selector('.wg-col-handle:not([hidden])')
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
    ed.js("wg.view.rows.forEach((r) => { r.sig = ''; }); wg.view.refresh()")
    assert abs(col_widths(ed)[0] - after[0]) < 1


@test
def header_row_toggles_from_the_toolbar(ed):
    ed.open()
    ed.caret('Role', 1)
    ed.page.wait_for_selector('.wg-table-toolbar:not([hidden])')
    toolbar(ed, 'Header')
    eq(table_attrs(ed).get('headerrow'), 'true')
    eq(ed.js("document.querySelector('#editor > table').dataset.headerRow"), 'true')
    eq(ed.js("getComputedStyle(document.querySelector('#editor > table td')).fontWeight"), '600')
    eq(ed.js("document.querySelector('.wg-table-toolbar button[data-action=header]').getAttribute('aria-pressed')"), 'true')
    ed.press('Mod+z')
    eq(ed.js("document.querySelector('#editor > table').dataset.headerRow ?? null"), None)


@test
def toolbar_never_covers_cells_or_text(ed):
    ed.open()
    fill(ed)
    ed.caret('Name', None)
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowDown')
    ed.page.wait_for_selector('.wg-table-toolbar:not([hidden])')
    hits = ed.js("""(() => {
      const bar = document.querySelector('.wg-table-toolbar').getBoundingClientRect();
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
    ed.page.wait_for_function('window.wg.bigLoadMs', timeout=60000)
    ed.js("""(() => {
      const v = wg.view, first = v.leaves[0];
      v.setSelection(first.start + first.len);
      v.insertTable(2, 2);
      const g = wg.editor.tableAt(v.getSelection().head);
      wg.editor.tableSetColumnWidths(g.cells[0].pos, [300, 100], 1, 0);
      v.refresh();
    })()""")
    ratio = "(() => { const c = [...document.querySelectorAll('#editor table col')].map((c) => c.getBoundingClientRect().width); return c.length ? c[0] / c[1] : null; })()"
    assert abs(ed.js(ratio) - 3) < 0.05, ed.js(ratio)
    ed.js("wg.view.setSelection(wg.editor.len())")
    ed.js("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")
    eq(ed.js("document.querySelectorAll('#editor table').length"), 0, 'the table is virtualized away')
    ed.js("document.getElementById('scroller').scrollTop = 0")
    ed.page.wait_for_function("document.querySelectorAll('#editor table').length === 1")
    assert abs(ed.js(ratio) - 3) < 0.05, ed.js(ratio)


# --- collaboration (dom-collab.html, in-page hub) ---

def open_collab(ed):
    q = 'backend=mock&latency=50' if ed.backend == 'mock' else 'latency=50'
    ed.page.goto(f'{BASE}/dom-collab.html?{q}')
    ed.page.wait_for_function('window.wgc && window.wgc.ready', timeout=15000)
    ed.page.wait_for_function('wgc.converged()', timeout=10000)
    return ed.page


def cell_leaf(p, client, text):
    row = p.evaluate("""(a) => {
      const r = wgc.clients.get(a.client).view.leaves.find((r) => r.text === a.text);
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
      const c = wgc.clients.get('alice'), v = c.view, first = v.leaves[0];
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
    p.wait_for_function("wgc.converged() && wgc.clients.get('bob').view.leaves.some((r) => r.text === 'c3')", timeout=15000)
    # Bob selects a1..b2 with Shift+arrows.
    a1 = cell_leaf(p, 'bob', 'a1')
    p.evaluate("(a) => { const v = wgc.clients.get('bob').view; v.focus(); v.setSelection(a.pos, a.pos); }", {'pos': a1['start'] + 2})
    p.keyboard.press('Shift+ArrowRight')
    p.keyboard.press('Shift+ArrowDown')
    eq(selected(ed, '#bob-editor'), ['a1', 'a2', 'b1', 'b2'])
    # Alice types into a selected cell and into one outside the selection.
    for text, add in (('c3', '!'), ('b2', 'X')):
        r = cell_leaf(p, 'alice', text)
        p.evaluate("(a) => wgc.edit('alice', a.at, a.at, a.add)", {'at': r['start'], 'add': add})
    # And adds a row above the table's first row, straight through her core:
    # the page has one DOM selection, which Bob's typing below needs.
    p.evaluate("""(() => {
      const c = wgc.clients.get('alice'), r = c.view.leaves.find((r) => r.text === 'a1');
      c.editor.tableInsertRow(r.start, 0, false, c.author, Date.now());
      c.view.refresh();
      c.onLocalChange();
    })()""")
    p.wait_for_function("wgc.converged() && wgc.clients.get('bob').view.leaves.some((r) => r.text === 'Xb2')", timeout=15000)
    eq(selected(ed, '#bob-editor'), ['a1', 'a2', 'b1', 'Xb2'], 'the same cells stay selected')
    eq(p.evaluate("document.getElementById('bob-editor').classList.contains('wg-cellsel')"), True)
    eq(p.evaluate("document.querySelectorAll('#bob-editor table tr').length"), 4)
    eq(p.evaluate("document.activeElement.id"), 'bob-editor')
    # Bob's typing still replaces his anchor cell.
    p.keyboard.type('Q')
    p.wait_for_function("wgc.converged() && wgc.clients.get('alice').view.leaves.some((r) => r.text === 'Q')", timeout=15000)
    eq(selected(ed, '#bob-editor'), [])
    texts = p.evaluate("wgc.clients.get('bob').view.leaves.map((r) => r.text)")
    for t in ('Q', 'a2', 'b1', 'Xb2', '!c3'):
        assert t in texts, (t, texts)
    # A caret in a cell stays on its character when a peer types before it.
    c2 = cell_leaf(p, 'bob', 'c2')
    p.evaluate("(a) => { const v = wgc.clients.get('bob').view; v.focus(); v.setSelection(a.pos, a.pos); }", {'pos': c2['start'] + 1})
    r = cell_leaf(p, 'alice', 'c2')
    p.evaluate("(a) => wgc.edit('alice', a.at, a.at, 'YY')", {'at': r['start']})
    p.wait_for_function("wgc.clients.get('bob').view.leaves.some((r) => r.text === 'YYc2')", timeout=15000)
    c2 = cell_leaf(p, 'bob', 'YYc2')
    eq(p.evaluate("wgc.clients.get('bob').view.getSelection()"), {'anchor': c2['start'] + 3, 'head': c2['start'] + 3})
    caret = p.evaluate("""(() => {
      const s = document.getSelection();
      return wgc.clients.get('bob').view.domToPos(s.focusNode, s.focusOffset);
    })()""")
    eq(caret, c2['start'] + 3)
    p.wait_for_function('wgc.converged()', timeout=15000)

if __name__ == '__main__':
    run()
