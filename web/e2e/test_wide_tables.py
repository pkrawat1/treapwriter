"""Tables with more columns than the page has room for: they scroll sideways."""
from harness import *
from test_tables import cell_center, col_widths, lay_out, selected

TABLE = "document.querySelector('#editor > table')"


def wide(ed, cols=8, rows=4, width=390):
    ed.page.set_viewport_size({'width': width, 'height': 800})
    lay_out(ed, [[f'r{r}c{c}' for c in range(cols)] for r in range(rows)])


def scrolled(ed):
    return ed.js(f'{TABLE}.scrollLeft')


def scroll_to(ed, x):
    ed.js(f'(x) => {{ {TABLE}.scrollLeft = x; }}', x)
    ed.page.wait_for_timeout(60)


def past_the_edges(ed, text):
    """How far the cell holding `text` lies outside what the table shows."""
    return ed.js("""(text) => {
      const t = document.querySelector('#editor > table').getBoundingClientRect();
      const c = tpw.view.leaves.find((l) => l.text.startsWith(text)).el.closest('td').getBoundingClientRect();
      return Math.max(0, t.left - c.left - 1, c.right - t.right - 1);
    }""", text)


@test
def columns_stay_readable_and_the_table_scrolls_inside_the_page(ed):
    wide(ed)
    assert min(col_widths(ed)) >= 48, col_widths(ed)
    eq(ed.js(f"""(() => {{
      const t = {TABLE};
      const root = document.getElementById('editor');
      const s = getComputedStyle(root);
      return [t.scrollWidth > t.clientWidth, t.clientWidth <= root.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
        document.documentElement.scrollWidth <= innerWidth, tpw.view.scroller.scrollWidth <= tpw.view.scroller.clientWidth, t.dataset.more];
    }})()"""), [True, True, True, True, 'end'])
    # On paper the columns share the page, as they do on a page wide enough.
    ed.page.emulate_media(media='print')
    eq(ed.js(f'getComputedStyle({TABLE}).display'), 'table')
    eq(ed.js(f'{TABLE}.offsetWidth <= {TABLE}.parentElement.clientWidth'), True)
    ed.page.emulate_media(media='screen')
    ed.page.set_viewport_size({'width': 1200, 'height': 800})
    ed.page.wait_for_function(f"getComputedStyle({TABLE}).display === 'table'")
    assert max(col_widths(ed)) - min(col_widths(ed)) < 1, col_widths(ed)
    ed.page.set_viewport_size({'width': 390, 'height': 800})
    ed.page.wait_for_function(f'{TABLE}.scrollWidth > {TABLE}.clientWidth')


@test
def the_keyboard_brings_a_column_into_view(ed):
    wide(ed)
    ed.caret('r1c0')
    for c in range(1, 8):
        ed.press('Tab')
        eq(past_the_edges(ed, f'r1c{c}'), 0, f'column {c}')
    assert scrolled(ed) > 0
    ed.press('Tab')
    eq((past_the_edges(ed, 'r2c0'), scrolled(ed)), (0, 0))
    # A caret scrolled out of sight comes back with what is typed.
    ed.caret('r2c7', None)
    scroll_to(ed, 0)
    ed.type('z')
    eq(past_the_edges(ed, 'r2c7z'), 0)
    # Cells selected with the keyboard.
    ed.caret('r1c3', None)
    for _ in range(3):
        ed.press('Shift+ArrowRight')
    eq(selected(ed), ['r1c3', 'r1c4', 'r1c5', 'r1c6'])
    eq(past_the_edges(ed, 'r1c6'), 0)
    # Up and Down stay in the column while it is scrolled.
    ed.caret('r0c6', 1)
    ed.press('ArrowDown')
    ed.press('ArrowDown')
    eq(ed.sel()['head'], ed.leaf('r2c6')['start'] + 1)


@test
def a_drag_held_at_the_edge_selects_the_columns_past_it(ed):
    wide(ed)
    x, y = cell_center(ed, 'r1c2')
    edge = ed.js(f'{TABLE}.getBoundingClientRect().right')
    m = ed.page.mouse
    m.move(x, y)
    m.down()
    m.move(x + 80, y, steps=3)
    m.move(edge - 3, y, steps=3)
    ed.page.wait_for_function(f'{TABLE}.scrollLeft >= {TABLE}.scrollWidth - {TABLE}.clientWidth - 1')
    m.up()
    eq(selected(ed), [f'r1c{c}' for c in range(2, 8)])


@test
def a_column_resizes_where_the_table_is_scrolled_to(ed):
    wide(ed)
    ed.caret('r1c5')
    scroll_to(ed, 200)
    before = col_widths(ed)
    x, y = ed.js("""(() => {
      const td = tpw.view.leaves.find((l) => l.text === 'r1c5').el.closest('td').getBoundingClientRect();
      return [td.right, td.top + td.height / 2];
    })()""")
    m = ed.page.mouse
    m.move(x - 1, y)
    m.down()
    m.move(x + 19, y, steps=4)
    ed.page.wait_for_timeout(50)
    handle = ed.js("(() => { const r = document.querySelector('.tpw-col-handle').getBoundingClientRect(); return r.left + r.width / 2; })()")
    assert abs(handle - (x + 20)) <= 2, (handle, x)
    m.up()
    after = col_widths(ed)
    assert abs(after[5] - before[5] - 20) <= 1 and abs(before[6] - after[6] - 20) <= 1, (before, after)
    assert max(abs(a - b) for a, b in zip(before[:5] + before[7:], after[:5] + after[7:])) <= 1, (before, after)
    assert abs(scrolled(ed) - 200) <= 1, scrolled(ed)


@test
def peers_carets_and_find_marks_keep_to_the_scrolled_text(ed):
    wide(ed)
    ed.js("""async () => {
      const { RemoteCursors } = await import('./src/dom/remote-cursors.js');
      const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'dom-collab.css' });
      await new Promise((resolve) => { css.onload = resolve; document.head.append(css); });
      const at = (text) => tpw.view.leaves.find((l) => l.text === text).start;
      const active = Date.now();
      new RemoteCursors(tpw.view).set([
        { id: 'a', name: 'Ann', color: '#a33', anchor: at('r1c1'), head: at('r1c1') + 2, active },
        { id: 'b', name: 'Bob', color: '#383', anchor: at('r2c1'), head: at('r2c6') + 2, active },
      ]);
    }""")
    # Each peer's caret against the text it is in, null when it is not drawn,
    # and whether any selected stretch reaches out of the table.
    look = """(() => {
      const t = document.querySelector('#editor > table').getBoundingClientRect();
      return [['a', 'r1c1'], ['b', 'r2c6']].map(([id, text]) => {
        const el = document.querySelector(`.tpw-remote[data-peer="${id}"] .tpw-remote-caret`).getBoundingClientRect();
        const leaf = tpw.view.leaves.find((l) => l.text === text);
        return el.width ? Math.abs(el.left + 1 - tpw.view._caretRect(leaf, leaf.start + 2).left) <= 1.5 : null;
      }).concat([...document.querySelectorAll('.tpw-remote-sel')].every((s) => {
        const r = s.getBoundingClientRect();
        return r.left >= t.left - 1 && r.right <= t.right + 1;
      }));
    })()"""
    eq(ed.js(look), [True, None, True])
    scroll_to(ed, 291)
    eq(ed.js(look), [None, True, True])
    scroll_to(ed, 0)
    ed.press('Mod+f')
    ed.page.wait_for_selector('.tpw-find input')
    ed.type('r3c6')
    ed.page.wait_for_function(f'{TABLE}.scrollLeft > 0')
    eq(past_the_edges(ed, 'r3c6'), 0)


@test
def tabbing_back_into_the_editor_does_not_stop_at_the_table(ed):
    wide(ed)
    ed.js("""() => {
      const after = Object.assign(document.createElement('button'), { id: 'after', textContent: 'after' });
      document.getElementById('editor').after(after);
      tpw.view.setCaret(tpw.view.leaves[0].start);
      after.focus();
    }""")
    ed.press('Shift+Tab')
    eq(ed.js('document.activeElement.id'), 'editor')


@test
def a_table_that_left_the_window_of_a_long_document_keeps_its_place(ed):
    ed.page.set_viewport_size({'width': 390, 'height': 800})
    ed.open()
    ed.js("""() => {
      tpw.editor.load(Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\\n'), 0);
      tpw.view.refresh();
      tpw.view.setCaret(tpw.view.leaves[4].start);
      tpw.view.insertTable(3, 9);
      tpw.view.setCaret(tpw.view.leaves[0].start);
    }""")
    ed.page.wait_for_selector('#editor > table')
    scroll_to(ed, 170)
    ed.js('tpw.view.scroller.scrollTop = 30000')
    ed.page.wait_for_function("!document.querySelector('#editor > table')")
    ed.js('tpw.view.scroller.scrollTop = 0')
    ed.page.wait_for_selector('#editor > table')
    eq(scrolled(ed), 170)


@test
def a_table_that_comes_while_the_editor_is_hidden_fits_once_it_shows(ed):
    ed.page.set_viewport_size({'width': 390, 'height': 800})
    ed.open()
    show = lambda on: ed.js(f"""new Promise((done) => {{
      tpw.view.scroller.style.display = '{'' if on else 'none'}';
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done)));
    }})""")
    show(False)
    ed.js("""() => {
      tpw.view.setCaret(tpw.view.leaves[0].start);
      tpw.view.insertTable(3, 9);
    }""")
    show(True)
    eq(ed.js(f"{TABLE}.classList.contains('tpw-table-wide')"), True)


if __name__ == '__main__':
    run()
