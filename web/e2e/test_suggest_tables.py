"""Suggested changes to the shape of a table: rows added and struck, their
look, their cards, and answers from two people."""
from harness import test, eq, run, BASE
from test_suggest import cards
from test_cell_paste import paste
from test_tables import copy, selected

SRC = ('<p>Above</p><table>' + ''.join(
    '<tr>' + ''.join(f'<td>{r}{c}</td>' for c in range(1, 4)) + '</tr>' for r in 'abcd') + '</table><p>Below</p>')

# Each row as [what its suggestions are, the text of its cells].
ROWS = """(sel) => [...document.querySelector(sel + ' table').rows].map((tr) => [
  ['ins', 'del'].filter((op) => tr.classList.contains('tpw-sug-' + op)).join(),
  [...tr.cells].map((td) => td.innerText.trim()).join(' ').trim()])"""


def table(ed, mode='suggest', query='', src=SRC):
    ed.open(query)
    ed.js("(a) => { tpw.ed.setHTML(a.src); tpw.view.setMode(a.mode); tpw.view.focus(); }", {'src': src, 'mode': mode})
    return ed


def rows(ed):
    return ed.js(ROWS, '#editor')


def tool(ed, name):
    ed.page.click(f'.tpw-table-toolbar [data-action="{name}"]')


def click_card(ed, what, button):
    ed.js('tpw.suggestions.refresh()')
    ed.js("""(a) => [...document.querySelectorAll('.tpw-suggestions .tpw-sug-card')]
      .find((c) => c.querySelector('.tpw-sug-what').textContent === a.what)
      .querySelectorAll('button').forEach((b) => { if (b.textContent === a.button) b.click(); })""", {'what': what, 'button': button})


@test
def rows_from_the_toolbar_are_suggestions(ed):
    table(ed)
    before = rows(ed)
    ed.caret('b2')
    tool(ed, 'row-below')
    ed.type('new')
    eq(rows(ed), [['', 'a1 a2 a3'], ['', 'b1 b2 b3'], ['ins', 'new'], ['', 'c1 c2 c3'], ['', 'd1 d2 d3']])
    ed.caret('d1')
    tool(ed, 'delete-row')
    eq(rows(ed)[4], ['del', 'd1 d2 d3'])
    eq(ed.sel()['anchor'], ed.leaf('d1')['start'], 'the caret stays in the row')
    eq(cards(ed), [['Alice', 'Add row\nAdd “new”'], ['Alice', 'Remove row']])
    # Added cells are tinted; struck ones are too, with their text struck and dimmed.
    look = ed.js("""() => [2, 4, 1].map((r) => {
      const td = document.querySelector('#editor table').rows[r].cells[1];
      const inner = getComputedStyle(td.firstElementChild);
      return [getComputedStyle(td).backgroundImage !== 'none', getComputedStyle(td).textDecorationLine, Number(inner.opacity) < 1];
    })""")
    eq(look, [[True, 'none', False], [True, 'line-through', True], [False, 'none', False]])
    click_card(ed, 'Remove row', 'Reject')
    click_card(ed, 'Add row\nAdd “new”', 'Reject')
    eq(rows(ed), before)
    eq(cards(ed), [])
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq([rows(ed)[2], rows(ed)[4]], [['ins', 'new'], ['del', 'd1 d2 d3']])
    click_card(ed, 'Remove row', 'Accept')
    click_card(ed, 'Add row\nAdd “new”', 'Accept')
    eq(rows(ed), [['', 'a1 a2 a3'], ['', 'b1 b2 b3'], ['', 'new'], ['', 'c1 c2 c3']])


@test
def a_header_row_is_a_suggestion(ed):
    table(ed)
    ed.caret('b2')
    tool(ed, 'header')
    eq(cards(ed), [['Alice', 'Format: header row']])
    look = """() => [0, 1].map((r) => {
      const { fontWeight, borderBottomStyle } = getComputedStyle(document.querySelector('#editor table').rows[r].cells[0]);
      return [Number(fontWeight) >= 600, borderBottomStyle];
    })"""
    eq(ed.js(look), [[True, 'dotted'], [False, 'solid']])
    click_card(ed, 'Format: header row', 'Reject')
    eq([ed.js(look), cards(ed)], [[[False, 'solid'], [False, 'solid']], []])
    ed.press('Mod+z')
    eq(cards(ed), [['Alice', 'Format: header row']])
    click_card(ed, 'Format: header row', 'Accept')
    eq([ed.js(look), cards(ed)], [[[True, 'solid'], [False, 'solid']], []])


@test
def tab_in_the_last_cell_suggests_a_row(ed):
    table(ed)
    ed.caret('d3')
    ed.press('Tab')
    ed.type('x')
    eq(rows(ed)[4], ['ins', 'x'])
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(len(rows(ed)), 4)
    ed.press('Mod+Shift+z')
    eq(rows(ed)[4], ['ins', ''])


@test
def a_card_selects_its_rows_and_a_caret_in_a_row_lights_its_card(ed):
    table(ed)
    ed.js("([a, b]) => tpw.view.cells.select(a, b)", [ed.leaf('b1')['start'], ed.leaf('c1')['start']])
    tool(ed, 'delete-row')
    eq(cards(ed), [['Alice', 'Remove 2 rows']])
    eq(selected(ed), ['b1', 'c1'], 'the selection stays')
    ed.caret('a1')
    lit = "document.querySelectorAll('#editor tr.tpw-sug-active').length"
    eq(ed.js(lit), 0)
    ed.caret('c3')
    eq(ed.js(lit), 2, 'a caret in one of its rows')
    ed.caret('a1')
    ed.page.click('.tpw-sug-card .tpw-sug-what')
    eq(selected(ed), ['b1', 'b2', 'b3', 'c1', 'c2', 'c3'])
    eq(ed.js(lit), 2)


COLUMNS = """() => [...document.querySelector('#editor table').rows].map((tr) => [...tr.cells].map((td) =>
  ['ins', 'del'].filter((op) => td.classList.contains('tpw-sug-' + op)).map((op) => op + ':').join('') + td.innerText.trim()).join(' '))"""


@test
def columns_from_the_toolbar_are_suggestions(ed):
    table(ed)
    ed.js("tpw.view.setMode('edit')")
    ed.caret('a1')
    tool(ed, 'header')
    ed.js("tpw.view.setMode('suggest')")
    before = ed.js(COLUMNS)
    ed.caret('b2')
    tool(ed, 'col-left')
    ed.type('new')
    eq(ed.js(COLUMNS), ['a1 ins: a2 a3', 'b1 ins:new b2 b3', 'c1 ins: c2 c3', 'd1 ins: d2 d3'])
    ed.caret('c3')
    tool(ed, 'delete-col')
    eq(ed.js(COLUMNS)[2], 'c1 ins: c2 del:c3')
    eq(cards(ed), [['Alice', 'Add column\nAdd “new”'], ['Alice', 'Remove column']])
    # In the header row as in the others.
    eq(ed.js("[...document.querySelector('#editor table').rows[0].cells].map((td) => getComputedStyle(td).backgroundImage !== 'none')"),
       [False, True, False, True])
    look = ed.js("""() => [1, 3, 0].map((c) => {
      const td = document.querySelector('#editor table').rows[2].cells[c];
      const inner = getComputedStyle(td.firstElementChild);
      return [getComputedStyle(td).backgroundImage !== 'none', getComputedStyle(td).textDecorationLine, Number(inner.opacity) < 1];
    })""")
    eq(look, [[True, 'none', False], [True, 'line-through', True], [False, 'none', False]])
    # A caret in the column lights it, and its card selects it.
    ed.caret('a1')
    eq(ed.js("document.querySelectorAll('#editor td.tpw-sug-active').length"), 0)
    ed.caret('d3')
    eq(ed.js("document.querySelectorAll('#editor td.tpw-sug-active').length"), 4)
    ed.caret('a1')
    ed.page.locator('.tpw-sug-card .tpw-sug-what', has_text='Remove column').click()
    eq(selected(ed), ['a3', 'b3', 'c3', 'd3'])
    click_card(ed, 'Remove column', 'Accept')
    click_card(ed, 'Add column\nAdd “new”', 'Reject')
    eq(ed.js(COLUMNS), ['a1 a2', 'b1 b2', 'c1 c2', 'd1 d2'])
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(ed.js(COLUMNS)[1], 'b1 ins:new b2 del:b3')
    click_card(ed, 'Remove column', 'Reject')
    click_card(ed, 'Add column\nAdd “new”', 'Reject')
    eq(ed.js(COLUMNS), before)


@test
def an_added_line_is_tinted_more_while_its_card_is_in_use(ed):
    tint = """() => [...document.querySelectorAll('#editor td.tpw-sug-ins, #editor tr.tpw-sug-ins > td')]
      .map((td) => getComputedStyle(td).backgroundImage)"""
    for button, cells in [('row-below', 3), ('col-right', 4)]:
        table(ed)
        ed.caret('b2')
        tool(ed, button)
        ed.page.wait_for_selector('.tpw-sug-card.tpw-active')
        on = ed.js(tint)
        ed.caret('Above')
        ed.page.wait_for_selector('.tpw-sug-card:not(.tpw-active)')
        off = ed.js(tint)
        eq([len(on), len(set(on)), len(off), len(set(off))], [cells, 1, cells, 1], button)
        assert 'none' not in on + off and on[0] != off[0], f'{button}: {on[0]} and {off[0]}'


@test
def a_suggested_column_the_author_deletes_is_gone(ed):
    table(ed)
    ed.caret('b3')
    tool(ed, 'col-right')
    ed.type('x')
    tool(ed, 'delete-col')
    eq([ed.js(COLUMNS)[1], cards(ed)], ['b1 b2 b3', []])


@test
def struck_rows_and_columns_are_not_counted_found_or_copied(ed):
    table(ed)
    words = lambda n: ed.page.wait_for_function(f"document.getElementById('wordcount').textContent.startsWith('{n} words')")
    words(14)
    ed.caret('b2')
    tool(ed, 'delete-row')
    ed.caret('c3')
    tool(ed, 'delete-col')
    # Two words of the text around, and two in each of three rows.
    words(8)
    ed.js("tpw.view.setSelection(0, tpw.editor.len())")
    text = copy(ed)
    eq([line.split() for line in text['text'].split('\n') if line.strip()], [['Above'], ['a1', 'a2'], ['c1', 'c2'], ['d1', 'd2'], ['Below']])
    eq('data-tpw-del' in text['html'], False)


@test
def deleting_the_table_is_a_suggestion_too(ed):
    table(ed)
    ed.caret('b2')
    tool(ed, 'delete-table')
    eq(ed.js("document.querySelector('#editor table').classList.contains('tpw-sug-del')"), True)
    eq(cards(ed), [['Alice', 'Remove table']])
    click_card(ed, 'Remove table', 'Accept')
    eq(ed.js("document.querySelectorAll('#editor table').length"), 0)
    ed.press('Mod+z')
    eq([len(rows(ed)), cards(ed)], [4, [['Alice', 'Remove table']]])


TOASTS = "[...document.querySelectorAll('.tpw-toast:not([hidden])')].map((el) => el.textContent)"


@test
def a_table_change_without_a_card_says_so(ed):
    table(ed)
    edge = ed.js("""(() => {
      const td = document.querySelector('#editor table td').getBoundingClientRect();
      return [td.right, td.top + td.height / 2];
    })()""")
    m = ed.page.mouse
    m.move(edge[0] - 1, edge[1])
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    m.down()
    m.move(edge[0] + 40, edge[1], steps=3)
    m.up()
    eq(ed.js(TOASTS), ['Column width changed. This cannot be a suggestion, so it applies right away.'])
    if ed.backend != 'mock':
        ed.caret('b2', None)
        ed.press('Shift+ArrowRight')
        tool(ed, 'merge')
        eq(ed.js(TOASTS), ['Cells merged. This cannot be a suggestion, so it applies right away.'])
        tool(ed, 'split')
        eq(ed.js(TOASTS), ['Cell split. This cannot be a suggestion, so it applies right away.'])
    eq(cards(ed), [])
    # Whoever leaves somebody's column no cell of its own hears that, however
    # they edit.
    if ed.backend != 'mock':
        for mode in ('suggest', 'edit'):
            table(ed)
            ed.caret('b3', None)
            tool(ed, 'col-right')
            eq(cards(ed), [['Alice', 'Add column']])
            ed.js(f"tpw.view.setMode('{mode}')")
            ed.js("""(() => {
              const { cells } = tpw.editor.tableAt(tpw.view.getSelection().head);
              tpw.view.cells.select(cells.find((c) => c.col === 2).pos, cells.at(-1).pos);
            })()""")
            tool(ed, 'merge')
            eq(ed.js(TOASTS), ['Cells merged. The suggested column has no cell of its own left, so it stays. Undo brings the suggestion back.'])
            eq(cards(ed), [])
            ed.press('Mod+z')
            eq(cards(ed), [['Alice', 'Add column']])
    # Nobody who edits directly needs to hear it.
    table(ed, mode='edit')
    ed.caret('b2', None)
    tool(ed, 'col-right')
    tool(ed, 'header')
    if ed.backend != 'mock':
        ed.press('Shift+ArrowDown')
        tool(ed, 'merge')
    eq(ed.js(TOASTS), [])


@test
def cells_pasted_past_the_end_come_as_suggested_rows(ed):
    table(ed)
    before = rows(ed)
    ed.caret('d1', 0)
    paste(ed, '1\t2\n3\t4\n5\t6')
    eq([kind for kind, _ in rows(ed)], ['', '', '', '', 'ins', 'ins'])
    eq(rows(ed)[5][1], '5 6')
    assert any('Add 2 rows' in what for _, what in cards(ed)), cards(ed)
    ed.js('tpw.suggestions.rejectAll()')
    eq(rows(ed), before)


@test
def a_wide_table_shows_its_suggested_lines_wherever_it_is_scrolled(ed):
    wide = '<table>' + ''.join(
        '<tr>' + ''.join(f'<td>{r}{c}</td>' for c in range(1, 31)) + '</tr>' for r in 'abc') + '</table><p>Below</p>'
    table(ed, src=wide)
    ed.caret('b30')
    tool(ed, 'col-right')
    tool(ed, 'delete-row')
    ed.caret('a1', 0)
    # What is seen of the struck row and the added column, past either end.
    seen = """() => {
      const t = document.querySelector('#editor table');
      const box = [t, ...function* () { for (let e = t.parentElement; e; e = e.parentElement) yield e; }()]
        .find((e) => e.scrollWidth > e.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(e).overflowX));
      const at = (left) => {
        box.scrollLeft = left;
        const view = box.getBoundingClientRect();
        return ['tr.tpw-sug-del > td', 'td.tpw-sug-ins'].map((sel) => [...t.querySelectorAll(sel)].filter((td) => {
          const r = td.getBoundingClientRect();
          return r.left >= view.left - 1 && r.right <= view.right + 1 && getComputedStyle(td).backgroundImage !== 'none';
        }).length);
      };
      return [at(0), at(box.scrollWidth)];
    }"""
    (row_start, col_start), (row_end, col_end) = ed.js(seen)
    assert row_start > 0 and row_end > 0, (row_start, row_end)
    eq([col_start, col_end], [0, 3])
    eq([what for _, what in cards(ed)], ['Add column', 'Remove row'])
    ed.js('tpw.suggestions.rejectAll()')
    eq([len(text.split()) for _, text in rows(ed)], [30, 30, 30])


# The mock's peers do not carry tables to each other.
@test(backends=['wasm'])
def two_people_suggest_and_answer_at_once(ed):
    p = ed.page
    p.goto(f'{BASE}/dom-collab.html?latency=50')
    p.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    p.wait_for_function('tpwc.converged()', timeout=10000)
    p.evaluate("""(() => {
      const c = tpwc.clients.get('alice'), v = c.view, e = c.editor, first = v.leaves[0];
      v.focus();
      v.setSelection(first.start + first.len);
      v.insertTable(3, 3);
      const { cells } = e.tableAt(v.getSelection().head);
      for (const x of [...cells].reverse()) {
        e.applyEdit(x.pos, x.pos, 'abc'[x.row] + (x.col + 1), c.author, Date.now(), -1);
      }
      v.refresh();
      c.onLocalChange();
    })()""")
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('bob').view.leaves.some((r) => r.text === 'c3')")
    before = p.evaluate(ROWS, '#bob-editor')
    eq(before, [['', 'a1 a2 a3'], ['', 'b1 b2 b3'], ['', 'c1 c2 c3']])

    # Both before either has heard of the other.
    p.evaluate("""async () => {
      const { tableActions } = await import('/src/dom/table-actions.js');
      for (const [who, text, id] of [['alice', 'a1', 'row-below'], ['bob', 'c3', 'delete-row']]) {
        const v = tpwc.clients.get(who).view;
        v.setMode('suggest');
        v.setSelection(v.leaves.find((r) => r.text === text).start);
        tableActions(v).find((a) => a.id === id).run();
      }
    }""")
    p.wait_for_function('tpwc.converged()')
    marked = [['', 'a1 a2 a3'], ['ins', ''], ['', 'b1 b2 b3'], ['del', 'c1 c2 c3']]
    for who in ('alice', 'bob'):
        eq(p.evaluate(ROWS, f'#{who}-editor'), marked, who)

    # Opposite answers at the same moment leave both with the same table.
    p.evaluate("""() => {
      tpwc.clients.get('alice').suggestions.acceptAll();
      tpwc.clients.get('bob').suggestions.rejectAll();
    }""")
    p.wait_for_function('tpwc.converged()')
    ends = [p.evaluate(ROWS, f'#{who}-editor') for who in ('alice', 'bob')]
    eq(ends[0], ends[1])
    assert ends[0] in (before, [marked[0], ['', ''], marked[2]]), ends[0]


def collab(p):
    p.goto(f'{BASE}/dom-collab.html?latency=50')
    p.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    p.wait_for_function('tpwc.converged()', timeout=10000)


CARDS = """(who) => [...tpwc.clients.get(who).suggestions.list()].map((s) => [s.ins, s.del, s.added, s.removed])"""


@test(backends=['wasm'])
def a_row_a_peer_wrote_in_outlives_the_table_as_suggested_text(ed):
    p = ed.page
    collab(p)
    p.evaluate("""() => {
      const c = tpwc.clients.get('alice'), v = c.view;
      v.focus();
      v.setSelection(v.leaves[0].start + v.leaves[0].len);
      v.insertTable(2, 2);
      const { cells } = c.editor.tableAt(v.getSelection().head);
      c.editor.applyEdit(cells[0].pos, cells[0].pos, 'corner', c.author, Date.now(), -1);
      v.refresh();
      c.onLocalChange();
    }""")
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('bob').view.leaves.some((r) => r.text === 'corner')")
    p.evaluate("""async () => {
      const { tableActions } = await import('/src/dom/table-actions.js');
      window.act = (who, id) => {
        const v = tpwc.clients.get(who).view;
        v.setSelection(v.leaves.find((r) => r.text === 'corner').start);
        tableActions(v).find((a) => a.id === id).run();
      };
      tpwc.setOffline('bob', true);
      const v = tpwc.clients.get('bob').view;
      v.setMode('suggest');
      act('bob', 'row-below');
      v.focus();
    }""")
    p.keyboard.type('mine')
    eq(p.evaluate(CARDS, 'bob'), [['mine', '', ['row'], []]])
    p.evaluate("act('alice', 'delete-table'); tpwc.setOffline('bob', false)")
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('alice').view.leaves.some((r) => r.text === 'mine')")
    for who in ('alice', 'bob'):
        eq(p.evaluate(CARDS, who), [['mine', '', [], []]], who)


@test(backends=['wasm'])
def a_peer_sees_what_a_word_file_suggests_about_rows(ed):
    p = ed.page
    collab(p)
    p.evaluate("""async () => {
      const io = await import('/src/export/doc-io.js');
      const { docxToIR } = await import('/src/export/docx-import.js');
      const { zipStore } = await import('/src/export/zip.js');
      const by = (tag, who) => `<w:${tag} w:id="1" w:author="${who}" w:date="2026-01-01T00:00:00Z"/>`;
      const said = (tag, who, text) => by(tag, who).replace('/>', '>') + `<w:r><w:t>${text}</w:t></w:r></w:${tag}>`;
      const line = (inner) => `<w:p>${inner}</w:p>`;
      const tr = (inner, sug = '') => `<w:tr><w:trPr>${sug}</w:trPr><w:tc>${inner}</w:tc></w:tr>`;
      const words = (text) => line(`<w:r><w:t>${text}</w:t></w:r>`);
      const nested = `<w:tbl>${tr(words('kept'))}${tr(words('struck'), by('del', 'Bo'))}</w:tbl>${line('')}`;
      const data = `<w:document xmlns:w="w"><w:body><w:tbl>${tr(nested)}${tr(line(said('ins', 'Ada', 'mine')), by('ins', 'Ada'))}</w:tbl>${words('end')}</w:body></w:document>`;
      const { ir } = await docxToIR(zipStore([{ name: 'word/document.xml', data }]));
      const c = tpwc.clients.get('alice');
      io.importIR(c.view, ir, { replace: true });
      c.view.refresh();
      c.onLocalChange();
    }""")
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('bob').view.leaves.some((r) => r.text === 'mine')")
    for who in ('alice', 'bob'):
        eq(p.evaluate(CARDS, who), [['', 'struck', [], []], ['mine', '', ['row'], []]], who)
    p.evaluate("tpwc.clients.get('bob').suggestions.acceptAll()")
    p.wait_for_function('tpwc.converged()')
    for who in ('alice', 'bob'):
        eq(p.evaluate("(who) => tpwc.clients.get(who).view.leaves.map((r) => r.text)", who), ['kept', 'mine', 'end'], who)


run()
