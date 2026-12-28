"""The editor's controls when the selection is mixed, a peer edits under them,
the document is locked, or there is only a keyboard."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from harness import test, run, eq, MOD  # noqa: E402
from test_find import open_find  # noqa: E402
from test_formatting import fresh, kinds, spans, attrs, pressed, set_mark_attr, BULLET, TB  # noqa: E402
from test_images import load, image, pick, middle  # noqa: E402
from test_tables import lay_out, cell_center, col_widths  # noqa: E402

IN_TEXT = "document.getElementById('editor').contains(document.activeElement)"
POP = "document.querySelector('.tpw-link-pop')"


def select_all_text(ed):
    ls = ed.js('tpw.view.leaves.map((r) => [r.start, r.start + r.len])')
    ed.select(ls[0][0], ls[-1][1])


def link(ed, text, off, length, href='https://example.com/'):
    s = ed.leaf(text)['start'] + off
    set_mark_attr(ed, s, s + length, 'link', href)
    return s


def peer(ed, js, arg=None):
    ed.js(f'(a) => tpw.view.applyUntracked((e) => {{ {js} }})', arg)


@test
def a_mixed_selection_shows_no_style_and_takes_any(ed):
    fresh(ed, [[0, 'one'], [1, 'two']])
    select_all_text(ed)
    eq(ed.js("document.querySelector('[data-cmd=style]').selectedIndex"), -1)
    ed.page.select_option(f'{TB} [data-cmd="style"]', '1')
    eq(kinds(ed), [1, 1])
    eq(ed.js("document.querySelector('[data-cmd=style]').value"), '1')
    ed.press('Mod+z')
    eq(kinds(ed), [0, 1])


@test
def text_of_two_sizes_shows_none_and_can_go_back_to_the_default(ed):
    fresh(ed, [[0, 'one two']])
    s = ed.leaf('one')['start']
    set_mark_attr(ed, s, s + 3, 'size', '24pt')
    set_mark_attr(ed, s, s + 3, 'font', 'Georgia')
    ed.select(s, s + 7)
    for cmd in ['size', 'font']:
        eq(ed.js("(c) => document.querySelector(`[data-cmd=${c}]`).selectedIndex", cmd), -1)
        ed.page.select_option(f'{TB} [data-cmd="{cmd}"]', '')
    eq(spans(ed, 0), [['one two', 0, {}]])


@test
def buttons_of_a_mixed_selection_are_not_pressed_and_outdent_works(ed):
    fresh(ed, [[BULLET, 'one', {'indent': '2'}], [0, 'two', {'align': 'center'}]])
    select_all_text(ed)
    eq([pressed(ed, 'align-center'), pressed(ed, 'align-left')], ['false', 'false'])
    eq(ed.js("document.querySelector('[data-cmd=outdent]').disabled"), False)
    a, b = ed.sel()['anchor'], ed.sel()['head']
    ed.select(b, a)
    eq(pressed(ed, 'list-bullet'), 'false')


@test
def a_link_form_closes_when_a_peer_takes_the_link_out(ed):
    fresh(ed, [[0, 'go to docs now']])
    s = link(ed, 'go', 6, 4)
    ed.select(s + 2, s + 2)
    ed.press('Mod+k')
    peer(ed, "e.applyEdit(a, a + 4, '', 9, 0, 0)", s)
    eq(ed.js(f'{POP}.hidden'), True)
    eq(ed.js(IN_TEXT), True, 'the keyboard is in the text')
    ed.press('Enter')
    assert 'example' not in ' '.join(ed.texts())


@test
def a_link_form_waits_while_the_user_copies_an_address_in_another_window(ed):
    fresh(ed, [[0, 'go to docs now']])
    s = ed.leaf('go')['start']
    ed.select(s + 6, s + 10)
    ed.press('Mod+k')
    # What a browser sends when the window loses the focus: the field stays
    # the active element of the page.
    ed.js("""(() => {
      document.hasFocus = () => false;
      document.activeElement.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
      delete document.hasFocus;
    })()""")
    eq(ed.js(f'{POP}.hidden'), False)
    ed.type('example.com')
    ed.press('Enter')
    eq(spans(ed, 0)[1], ['docs', 0, {'link': 'https://example.com'}])


@test
def part_of_a_link_selected_edits_the_whole_link(ed):
    fresh(ed, [[0, 'go to our docs now']])
    s = link(ed, 'go', 6, 8)
    ed.select(s + 4, s + 8)
    ed.press('Mod+k')
    ed.press('Mod+a')
    ed.type('https://new.org/')
    ed.press('Enter')
    eq(spans(ed, 0)[1], ['our docs', 0, {'link': 'https://new.org/'}])
    eq(ed.sel(), {'anchor': s + 4, 'head': s + 8})
    ed.press('Mod+z')
    eq(spans(ed, 0)[1], ['our docs', 0, {'link': 'https://example.com/'}])


@test
def escape_puts_the_link_chip_away_until_the_caret_leaves(ed):
    fresh(ed, [[0, 'go to docs now']])
    s = link(ed, 'go', 6, 4)
    ed.select(s + 2, s + 2)
    eq(ed.js(f'{POP}.hidden'), False)
    ed.press('Escape')
    eq(ed.js(f'{POP}.hidden'), True)
    peer(ed, "e.applyEdit(a, a, 'x', 9, 0, 0)", s - 6)
    eq(ed.js(f'{POP}.hidden'), True)
    ed.select(s - 4, s - 4)
    ed.select(s + 3, s + 3)
    eq(ed.js(f'{POP}.hidden'), False)


@test
def alt_enter_opens_the_link_at_the_caret(ed):
    fresh(ed, [[0, 'go to docs now']])
    s = link(ed, 'go', 6, 4)
    ed.js('window.opened = []; window.open = (...a) => { opened.push(a[0]); }; 0')
    ed.select(s + 2, s + 2)
    ed.press('Alt+Enter')
    eq(ed.js('opened'), ['https://example.com/'])
    eq(ed.texts()[0], 'go to docs now')


@test
def locking_the_view_leaves_a_link_form_open_and_the_document_alone(ed):
    fresh(ed, [[0, 'go to docs now']])
    s = ed.leaf('go')['start']
    ed.select(s + 6, s + 10)
    ed.press('Mod+k')
    ed.js('tpw.view.setReadOnly(true)')
    ed.type('example.org')
    ed.press('Enter')
    eq(ed.js(f'{POP}.hidden'), False)
    eq(ed.js("document.querySelectorAll('#editor a').length"), 0)
    ed.press('Escape')
    eq(ed.js(f'{POP}.hidden'), True)
    eq(ed.js(IN_TEXT), True)


@test
def a_picture_a_peer_deletes_leaves_the_keyboard_in_the_text(ed):
    load(ed, 'one', image('pic'), 'two')
    pick(ed)
    ed.page.click('.tpw-image-alt')
    leaf = ed.leaf('![pic')
    peer(ed, "e.applyEdit(a[0], a[1], '', 9, 0, 0)", [leaf['start'], leaf['start'] + leaf['len']])
    ed.page.wait_for_timeout(50)
    eq(ed.js("document.querySelector('.tpw-image-tools').hidden"), True)
    eq(ed.js(IN_TEXT), True)


@test
def a_picture_resized_as_the_view_is_locked_keeps_its_size(ed):
    load(ed, 'one', image('pic', width=300), 'two')
    pick(ed)
    x, y = middle(ed, '.tpw-image-handle')
    m = ed.page.mouse
    m.move(x, y)
    m.down()
    m.move(x - 100, y, steps=3)
    ed.js('tpw.view.setReadOnly(true)')
    m.up()
    eq(ed.js("document.querySelector('#editor img').getBoundingClientRect().width"), 300)


@test
def escape_gives_a_dragged_column_its_width_back(ed):
    ed.open()
    before = col_widths(ed)
    x, y = ed.js("""(() => {
      const td = document.querySelector('#editor > table td').getBoundingClientRect();
      return [td.right, td.top + td.height / 2];
    })()""")
    m = ed.page.mouse
    m.move(x - 1, y)
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    m.down()
    m.move(x + 60, y, steps=3)
    assert col_widths(ed)[0] > before[0] + 30
    ed.press('Escape')
    m.move(x + 90, y, steps=2)
    m.up()
    eq([round(w) for w in col_widths(ed)], [round(w) for w in before])
    eq(ed.js('tpw.view.canUndo()'), False)


@test
def enter_presses_the_find_bars_buttons(ed):
    ed.open()
    ed.js("tpw.editor.load('cat cat cat', 0); tpw.view.refresh()")
    open_find(ed, 'cat', replace=True)
    ed.page.focus('.tpw-find-next')
    ed.press('Enter')
    eq(ed.page.inner_text('.tpw-find-count'), '2 of 3')
    ed.page.fill('.tpw-find-replace', 'dog')
    ed.page.focus('.tpw-find-replace-all')
    ed.press('Enter')
    eq(ed.texts(), ['dog dog dog'])
    eq(ed.js("document.querySelector('.tpw-find').contains(document.activeElement)"), True, 'the button is off, the keyboard still here')
    ed.press('Mod+z')
    ed.page.focus('.tpw-find-close')
    ed.press('Enter')
    eq(ed.js("document.querySelector('.tpw-find').hidden"), True)


@test
def escape_in_the_text_closes_the_find_bar_and_leaves_the_caret(ed):
    fresh(ed, [[0, 'one cat'], [0, 'two']])
    open_find(ed, 'cat')
    at = ed.caret('two', 2)
    ed.press('Escape')
    eq(ed.js("document.querySelector('.tpw-find').hidden"), True)
    eq(ed.sel(), {'anchor': at, 'head': at})


@test
def option_types_its_letters_into_the_find_bar_on_a_mac(ed):
    fresh(ed, [[0, 'gar\u00e7on']])
    open_find(ed, 'gar')
    stopped = ed.js("""(() => {
      const e = new KeyboardEvent('keydown', { key: '\u00e7', code: 'KeyC', altKey: true, bubbles: true, cancelable: true });
      document.querySelector('.tpw-find-input').dispatchEvent(e);
      return e.defaultPrevented;
    })()""")
    eq(stopped, MOD != 'Meta')


@test
def formatting_a_picture_or_a_formula_alone_changes_nothing(ed):
    load(ed, 'one', image('pic'), '$$x$$', 'two')
    before = ed.js('tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => JSON.stringify(b.spans ?? b.attrs))')
    out = []
    formula = ed.leaf('$$x$$')['start']
    ed.select(formula, formula + 5)
    ed.press('Mod+k')
    eq(ed.js(f'{POP}.hidden'), True, 'no link form for a formula')
    eq(ed.js('tpw.formatBar.buttons.link.disabled'), True)
    pick(ed)
    for cmd in ['bold', 'clear']:
        ed.js('(c) => tpw.formatBar.buttons[c].click()', cmd)
        out.append(ed.js('tpw.view.canUndo()'))
    ed.page.select_option(f'{TB} [data-cmd="size"]', '24pt')
    out.append(ed.js('tpw.view.canUndo()'))
    eq(out, [False] * 3)
    eq(ed.js('tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => JSON.stringify(b.spans ?? b.attrs))'), before)


@test
def typing_puts_the_right_click_menu_away(ed):
    lay_out(ed, [['a1', 'b1'], ['a2', 'b2']])
    ed.page.mouse.click(*cell_center(ed, 'b2'), button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    ed.press('Shift')
    eq(ed.page.is_visible('.tpw-table-menu'), True)
    ed.press('x')
    eq(ed.page.is_visible('.tpw-table-menu'), False)
    assert 'x' in ''.join(ed.texts())


@test(backends=['wasm'])
def a_table_a_peer_deletes_under_a_column_drag_takes_the_handle_with_it(ed):
    lay_out(ed, [['a1', 'b1'], ['a2', 'b2']])
    x, y = ed.js("""(() => {
      const td = document.querySelector('#editor > table td').getBoundingClientRect();
      return [td.right, td.top + td.height / 2];
    })()""")
    m = ed.page.mouse
    m.move(x - 1, y)
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    m.down()
    m.move(x + 30, y, steps=3)
    ed.js("tpw.view.applyUntracked((e) => e.tableDelete(tpw.view.leaves[1].start, 9, Date.now()))")
    m.move(x + 60, y, steps=3)
    eq(ed.page.is_visible('.tpw-col-handle'), False)
    m.up()
    eq(ed.texts(), ['above', 'below'])
    eq(ed.js('tpw.view.canUndo()'), False)


@test
def every_popup_stays_in_a_small_window(ed):
    """Half of a small laptop's window, which is also what a zoom of 200%
    leaves."""
    ed.page.set_viewport_size({'width': 420, 'height': 360})
    lay_out(ed, [['a1', 'b1'], ['a2', 'b2']])
    s = ed.leaf('above')['start']
    ed.select(s, s + 5)

    def inside(sel):
        r = ed.js("(s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom, r.width]; }", sel)
        assert r[4] > 0 and r[0] >= 0 and r[1] >= 0 and r[2] <= 420 and r[3] <= 360, f'{sel} {r}'

    ed.press('Mod+k')
    inside('.tpw-link-pop')
    ed.press('Escape')
    ed.press('Mod+f')
    inside('.tpw-find')
    ed.press('Escape')
    for cmd in ['color', 'line-spacing', 'text-direction', 'break', 'case']:
        if ed.js("tpw.formatBar.more.menu.hidden"):
            ed.js("tpw.formatBar.more.btn.click()")
        inside('.tpw-tb-more-menu')
        ed.js('(c) => tpw.formatBar.buttons[c].click()', cmd)
        inside('.tpw-tb-palette:not([hidden])')
        ed.press('Escape')
        eq(ed.js("document.querySelectorAll('.tpw-tb-palette:not([hidden])').length"), 0, cmd)
    ed.js("tpw.formatBar.buttons.image.click()")
    inside('.tpw-image-form')
    ed.press('Escape')
    ed.page.locator('#editor td').nth(3).scroll_into_view_if_needed()
    ed.page.mouse.click(*cell_center(ed, 'b2'), button='right')
    inside('.tpw-table-menu')
    ed.press('Escape')
    eq(ed.page.is_visible('.tpw-table-menu'), False)


if __name__ == '__main__':
    run()
