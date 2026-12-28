"""Writing with a finger: taps, swipes, the selection's handles and an
on-screen keyboard.

In Chrome the touches go in through the DevTools protocol, and the browser makes
its own gestures, scrolling and mouse events out of them. Firefox gets taps the
same way, but no scrolling and no `pointer: coarse`. Neither has the handles, a
long press or a keyboard on a desktop computer, so a stretched selection is set
by script (which is all the page hears of a handle), a long press is the event it
ends in, and the keyboard is a smaller visual viewport.
"""
import firefox
from harness import FIREFOX, test, eq, run
from test_composition import commit, comp

PHONE = (360, 740)
TABLET = (820, 1180)
CELLS = "[...document.querySelectorAll('td')].map((td) => td.textContent)"
KEYBOARD = """(height) => {
  Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => height });
  visualViewport.dispatchEvent(new Event('resize'));
}"""


class Finger:
    def __init__(self, ed):
        self.ed, self.page = ed, ed.page
        self.cdp = None if FIREFOX else ed.page.context.new_cdp_session(ed.page)

    def _send(self, kind, *at):
        points = [{'x': at[0], 'y': at[1]}] if at else []
        self.cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': points})

    def slide(self, start, end, steps=8):
        """Down at `start`, along to `end` and up."""
        if FIREFOX:
            moves = [{'type': 'pointerMove', 'x': round(end[0]), 'y': round(end[1]), 'duration': 100}] if end != start else []
            self.page.act({'type': 'pointer', 'id': 'finger', 'parameters': {'pointerType': 'touch'}, 'actions': [
                {'type': 'pointerMove', 'x': round(start[0]), 'y': round(start[1])}, {'type': 'pointerDown', 'button': 0},
                {'type': 'pause', 'duration': 30}, *moves, {'type': 'pointerUp', 'button': 0}]})
        else:
            self._send('touchStart', *start)
            self.page.wait_for_timeout(30)
            for i in range(1, steps + 1) if end != start else ():
                self._send('touchMove', *(a + (b - a) * i / steps for a, b in zip(start, end)))
                self.page.wait_for_timeout(16)
            self._send('touchEnd')
        self.page.wait_for_timeout(100)

    def tap(self, x, y):
        self.slide((x, y), (x, y))

    def tap_on(self, selector, nth=0):
        self.tap(*self.middle(selector, nth))

    def swipe(self, start, end):
        if FIREFOX:
            raise firefox.Unsupported('a touch from BiDi does not scroll')
        self.slide(start, end)
        self.page.wait_for_timeout(400)

    def middle(self, selector, nth=0):
        x, y, width, height = box(self.ed, selector, nth)
        return x + width / 2, y + height / 2


def box(ed, selector, nth=0):
    found = ed.js("""([selector, nth]) => {
      const r = [...document.querySelectorAll(selector)].filter((e) => e.getClientRects().length)[nth]?.getBoundingClientRect();
      return r && [r.left, r.top, r.width, r.height];
    }""", [selector, nth])
    assert found, f'{selector} does not show'
    return found


def shows(ed, selector):
    return ed.js("(s) => [...document.querySelectorAll(s)].some((e) => e.getClientRects().length > 0)", selector)


def point(ed, text, off):
    """The point `off` letters into the leaf that starts with `text`."""
    row = ed.leaf(text)
    return ed.js("""(pos) => {
      const at = tpw.view.posToDom(pos);
      const range = document.createRange();
      range.setStart(at.node, at.offset);
      range.setEnd(at.node, Math.min(at.offset + 1, at.node.length));
      const r = range.getBoundingClientRect();
      return [r.left + 1, r.top + r.height / 2];
    }""", row['start'] + off)


def bring(ed, text, block='center'):
    ed.js("""([text, block]) => tpw.view.leaves.find((l) => l.text.startsWith(text)).el.scrollIntoView({ block, behavior: 'instant' })""", [text, block])
    ed.page.wait_for_timeout(150)


def stretch(ed, start, end):
    """The selection as the browser's handles leave it, from (leaf, letter) to
    (leaf, letter), leaves counted among those of the table's cells."""
    ed.js("""([a, b]) => {
      const cells = tpw.view.leaves.filter((l) => l.depth === 3);
      const [from, to] = [a, b].map(([leaf, off]) => tpw.view.posToDom(cells[leaf].start + off));
      getSelection().setBaseAndExtent(from.node, from.offset, to.node, to.offset);
    }""", [start, end])
    ed.page.wait_for_timeout(100)


def long_press(ed, x, y):
    """What a long press ends in. True when the browser's own menu opens."""
    return ed.js("""([x, y]) => {
      const at = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, pointerType: 'touch', pointerId: 9 };
      const el = document.elementFromPoint(x, y);
      el.dispatchEvent(new PointerEvent('pointerdown', at));
      el.dispatchEvent(new PointerEvent('pointercancel', at));
      return el.dispatchEvent(new PointerEvent('contextmenu', { ...at, button: 0 }));
    }""", [x, y])


def compose(ed, word):
    s = ed.page.context.new_cdp_session(ed.page)
    for n in range(1, len(word) + 1):
        comp(s, word[:n])
    return s


def more(finger, selector):
    """Taps a control of the toolbar, which may be in its overflow menu."""
    if not shows(finger.ed, selector):
        finger.tap_on('[data-cmd="more"]')
    finger.tap_on(selector)


# --- an on-screen keyboard has the word in a composition


@test(touch=PHONE)
def a_button_tapped_mid_word_acts_on_the_word(ed):
    ed.open()
    finger = Finger(ed)
    finger.tap(*point(ed, 'Lists', 4))
    s = compose(ed, 'abc')
    more(finger, '[data-cmd="list-bullet"]')
    eq(ed.leaves()[2], [9, 'Listabcs', 0])
    eq(ed.sel(), ed.dom_sel())
    commit(s, 'd')
    eq(ed.leaves()[2], [9, 'Listabcds', 0])


@test(touch=PHONE)
def bold_tapped_mid_word_is_for_the_letters_after_it(ed):
    ed.open()
    finger = Finger(ed)
    finger.tap(*point(ed, 'Lists', 4))
    s = compose(ed, 'abc')
    finger.tap_on('[data-cmd="bold"]')
    commit(s, 'd')
    eq(ed.js("tpw.view.leaves[2].el.innerHTML"), 'Listabc<strong>d</strong>s')


@test(touch=PHONE)
def a_colour_picked_mid_word_is_for_the_letters_after_it(ed):
    ed.open()
    finger = Finger(ed)
    finger.tap(*point(ed, 'Lists', 4))
    s = compose(ed, 'abc')
    more(finger, '[data-cmd="color"]')
    finger.tap_on('.tpw-tb-palette .tpw-swatch:not(.tpw-swatch-none)', 3)
    commit(s, 'd')
    eq(ed.js("tpw.view.leaves[2].el.innerHTML"), 'Listabc<span style="color: rgb(204, 0, 0);">d</span>s')


@test(touch=PHONE)
def a_row_added_mid_word_keeps_the_word(ed):
    ed.open()
    bring(ed, 'Role')
    finger = Finger(ed)
    finger.tap(*point(ed, 'Role', 3))
    compose(ed, 'abc')
    finger.tap_on('[data-action="row-below"]')
    eq(ed.js(CELLS)[:6], ['Name', 'Rolabce', 'Notes', '', '', ''])
    eq(len(ed.js(CELLS)), 12)


@test(touch=PHONE)
def a_picture_tapped_mid_word_is_selected(ed):
    ed.open()
    bring(ed, 'Type anywhere')
    finger = Finger(ed)
    finger.tap(*point(ed, 'Type anywhere', 4))
    compose(ed, 'abc')
    finger.tap_on('img.tpw-image')
    assert ed.texts()[-1].startswith('Typeabc '), ed.texts()[-1]
    image = ed.leaf('![sample]')
    eq(ed.sel(), {'anchor': image['start'], 'head': image['start'] + image['len']})


@test(touch=PHONE)
def a_suggestion_accepted_mid_word_is_the_one_on_the_card(ed):
    ed.open()
    finger = Finger(ed)
    ed.js("tpw.view.setMode('suggest')")
    ed.caret('Bullets', 7)
    ed.type('XY')
    ed.js("tpw.view.setMode('edit')")
    start = ed.leaf('BulletsXY')['start']
    ed.select(start + 8, start + 8)
    ed.page.wait_for_selector('.tpw-sug-accept')
    compose(ed, 'abc')
    finger.tap_on('.tpw-sug-accept')
    eq([t for t in ed.texts() if t.startswith('Bullets')], ['BulletsXabcY group into one list'])
    eq(ed.js("document.querySelectorAll('ins.tpw-sug-ins').length"), 0)


# --- a long press


@test(touch=PHONE)
def a_long_press_on_text_leaves_the_browsers_menu(ed):
    ed.open()
    eq(long_press(ed, *point(ed, 'Numbered items', 3)), True, 'numbered item')
    bring(ed, 'Role')
    eq(long_press(ed, *point(ed, 'Role', 2)), True, 'cell')
    eq(shows(ed, '.tpw-table-menu'), False)


@test(touch=PHONE)
def a_right_click_after_a_finger_opens_the_menu(ed):
    ed.open()
    bring(ed, 'Role')
    x, y = point(ed, 'Role', 2)
    Finger(ed).tap(x, y)
    ed.page.mouse.click(x, y, button='right')
    ed.page.wait_for_selector('.tpw-table-menu')
    eq(shows(ed, '.tpw-table-menu [data-action="para-below"]'), True)


@test(touch=PHONE)
def a_long_press_on_a_number_opens_the_numbering_menu(ed):
    ed.open()
    left, top, _, height = ed.js("""(() => {
      const r = tpw.view.leaves.find((l) => l.text.startsWith('Backspace at')).el.getBoundingClientRect();
      return [r.left, r.top, r.width, r.height];
    })()""")
    eq(long_press(ed, left - 12, top + 12), False)
    Finger(ed).tap_on('.tpw-table-menu [data-action="restart-numbering"]')
    eq(ed.js("tpw.editor.blocks(0, tpw.editor.blockCount()).find((b) => b.text.startsWith('Backspace at')).attrs.start"), '1')


@test(touch=PHONE)
def the_table_bar_leads_a_finger_to_the_whole_menu(ed):
    ed.open()
    bring(ed, 'Role')
    finger = Finger(ed)
    finger.tap(*point(ed, 'Role', 2))
    ed.js("document.querySelector('.tpw-table-toolbar').scrollLeft = 9999")
    finger.tap_on('.tpw-table-toolbar [data-action="more"]')
    count = len(ed.texts())
    finger.tap_on('.tpw-table-menu [data-action="para-below"]')
    eq(len(ed.texts()), count + 1)
    eq(ed.js('tpw.view.hasFocus()'), True)


@test
def a_mouse_gets_the_table_bar_it_had(ed):
    ed.open()
    bring(ed, 'Role')
    ed.page.mouse.click(*point(ed, 'Role', 2))
    ed.page.wait_for_selector('.tpw-table-toolbar')
    eq(shows(ed, '.tpw-table-toolbar [data-action="more"]'), False)
    eq(shows(ed, '.tpw-col-grip'), False)


# --- cells


@test(touch=PHONE)
def a_selection_stretched_over_cells_selects_them(ed):
    ed.open()
    bring(ed, 'Role')
    finger = Finger(ed)
    finger.tap(*point(ed, 'Name', 2))
    stretch(ed, (0, 1), (1, 2))
    eq(ed.js("document.querySelectorAll('.tpw-cell-selected').length"), 2)
    # The handle goes on from there.
    stretch(ed, (0, 0), (4, 0))
    eq(ed.js("document.querySelectorAll('.tpw-cell-selected').length"), 4)
    stretch(ed, (0, 0), (0, 3))
    eq(ed.js("document.querySelectorAll('.tpw-cell-selected').length"), 0)
    eq(ed.js('getSelection().toString()'), 'Nam')
    stretch(ed, (1, 2), (0, 1))
    ed.press('Backspace')
    eq(ed.js(CELLS)[:3], ['', '', 'Notes'])


@test(touch=PHONE, backends=['wasm'])
def a_finger_merges_cells(ed):
    ed.open()
    bring(ed, 'Role')
    finger = Finger(ed)
    finger.tap(*point(ed, 'Name', 2))
    stretch(ed, (0, 1), (1, 2))
    ed.js("document.querySelector('.tpw-table-toolbar').scrollLeft = 9999")
    finger.tap_on('.tpw-table-toolbar [data-action="merge"]')
    eq(ed.js("document.querySelector('td').colSpan"), 2)


@test(touch=PHONE)
def typing_over_stretched_cells_replaces_the_first(ed):
    ed.open()
    bring(ed, 'Role')
    Finger(ed).tap(*point(ed, 'Name', 2))
    stretch(ed, (0, 1), (1, 2))
    commit(compose(ed, 'ab'), 'ab')
    eq(ed.js(CELLS)[:3], ['ab', 'Role', 'Notes'])


@test(touch=PHONE)
def a_tap_in_selected_cells_puts_the_caret_there(ed):
    ed.open()
    bring(ed, 'Role')
    finger = Finger(ed)
    finger.tap(*point(ed, 'Name', 2))
    stretch(ed, (0, 1), (1, 2))
    finger.tap(*point(ed, 'Role', 3))
    eq(ed.js("document.querySelectorAll('.tpw-cell-selected').length"), 0)
    ed.type('x')
    eq(ed.js(CELLS)[:3], ['Name', 'Rolxe', 'Notes'])


@test
def a_selection_over_cells_by_keys_stays_text(ed):
    ed.open()
    bring(ed, 'Role')
    x, y = point(ed, 'Name', 2)
    Finger(ed).tap(x, y)
    ed.press('ArrowRight')
    stretch(ed, (0, 1), (1, 2))
    eq(ed.js('tpw.view.cells.active'), False)
    ed.page.mouse.click(x, y)
    stretch(ed, (0, 1), (1, 2))
    eq(ed.js('tpw.view.cells.active'), False)


# --- columns and pictures


def widths(ed):
    return ed.js("[...document.querySelectorAll('tr:first-child td')].map((td) => Math.round(td.getBoundingClientRect().width))")


@test(touch=PHONE)
def a_grip_resizes_the_column_of_the_caret(ed):
    ed.open()
    bring(ed, 'Role')
    finger = Finger(ed)
    finger.tap(*point(ed, 'Name', 2))
    was = widths(ed)
    x, y = finger.middle('.tpw-col-grip')
    finger.slide((x, y), (x + 40, y))
    now = widths(ed)
    assert abs(now[0] - was[0] - 40) <= 2 and abs(now[2] - was[2]) <= 1, (was, now)
    # It goes along, and in the last column it is at the border before it.
    assert abs(finger.middle('.tpw-col-grip')[0] - x - 40) <= 2
    finger.tap(*point(ed, 'Notes', 2))
    x, y = finger.middle('.tpw-col-grip')
    finger.slide((x, y), (x - 20, y))
    assert abs(widths(ed)[2] - now[2] - 20) <= 2, (now, widths(ed))
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(widths(ed), was)


@test(touch=PHONE)
def a_tap_on_the_grip_goes_to_the_text_under_it(ed):
    ed.open()
    ed.caret('Bullets', None)
    ed.js('tpw.view.insertTable(2, 3)')
    ed.page.wait_for_timeout(100)
    finger = Finger(ed)
    finger.tap_on('td')
    x, y = finger.middle('.tpw-col-grip')
    finger.tap(x, y + 16)
    eq(ed.js("tpw.view.cells._cellEl(getSelection().anchorNode)"), None)
    eq(shows(ed, '.tpw-col-grip'), False)


@test(touch=PHONE)
def the_grip_of_a_long_table_is_in_sight(ed):
    ed.open()
    ed.caret('Bullets', None)
    ed.js('tpw.view.insertTable(40, 3)')
    ed.page.wait_for_timeout(100)
    finger = Finger(ed)
    ed.js("document.querySelector('td').scrollIntoView({ block: 'center', behavior: 'instant' })")
    ed.page.wait_for_timeout(150)
    finger.tap_on('td')
    _, top, _, height = box(ed, '.tpw-col-grip')
    foot = ed.js("document.getElementById('scroller').getBoundingClientRect().bottom")
    assert top + height <= foot, (top, height, foot)
    ed.js("document.getElementById('scroller').scrollTop += 100")
    ed.page.wait_for_timeout(150)
    _, top, _, height = box(ed, '.tpw-col-grip')
    assert foot - 60 < top + height <= foot, (top, height, foot)


@test(touch=PHONE)
def a_picture_is_resized_by_a_finger_beside_its_handle(ed):
    ed.open()
    if not ed.js("matchMedia('(pointer: coarse)').matches"):
        raise firefox.Unsupported('no coarse pointer')
    finger = Finger(ed)
    ed.js("document.querySelector('img.tpw-image').scrollIntoView({ block: 'center', behavior: 'instant' })")
    ed.page.wait_for_timeout(150)
    finger.tap_on('img.tpw-image')
    was = box(ed, 'img.tpw-image')[2]
    x, y = finger.middle('.tpw-image-handle')
    finger.slide((x + 13, y - 18), (x - 87, y - 18))
    eq(round(was - box(ed, 'img.tpw-image')[2]), 100)


# --- an on-screen keyboard over the page


def caret_box(ed):
    return ed.js("""(() => {
      const leaf = tpw.view._leafRowAt(tpw.view.sel.head);
      const { top, bottom } = tpw.view._caretRect(leaf, tpw.view.sel.head) ?? leaf.el.getBoundingClientRect();
      return [top, bottom];
    })()""")


@test(touch=PHONE)
def the_caret_stays_above_the_keyboard(ed):
    ed.open()
    finger = Finger(ed)
    finger.tap(*point(ed, 'A quote line', 3))
    assert caret_box(ed)[1] > 450, caret_box(ed)
    ed.js(KEYBOARD, 400)
    ed.page.wait_for_timeout(100)
    assert caret_box(ed)[1] <= 400, caret_box(ed)
    for _ in range(8):
        ed.press('Enter')
    ed.type('x')
    assert caret_box(ed)[1] <= 400, caret_box(ed)


@test(touch=PHONE)
def the_end_of_the_document_comes_above_the_keyboard(ed):
    ed.open()
    if FIREFOX:
        raise firefox.Unsupported('the visual viewport is always the window')
    # A page enlarged by a pinch has a visual viewport that can really move.
    ed.page.context.new_cdp_session(ed.page).send('Emulation.setPageScaleFactor', {'pageScaleFactor': 1.8})
    ed.page.wait_for_timeout(200)
    ed.select(ed.js('tpw.editor.len()'), ed.js('tpw.editor.len()'))
    ed.type('x')
    ed.page.wait_for_timeout(100)
    top, bottom = ed.js('[visualViewport.offsetTop, visualViewport.offsetTop + visualViewport.height]')
    caret = caret_box(ed)
    assert top <= caret[0] and caret[1] <= bottom + 1, (top, bottom, caret)


@test(touch=PHONE)
def the_link_form_is_above_the_keyboard(ed):
    ed.open()
    finger = Finger(ed)
    row = ed.leaf('Backspace at')
    ed.select(row['start'], row['start'] + 9)
    foot = ed.js("(pos) => { const at = tpw.view.posToDom(pos).node.parentElement.getBoundingClientRect(); return at.top + 24; }", row['start'])
    more(finger, '[data-cmd="link"]')
    ed.js(KEYBOARD, foot + 20)
    ed.page.wait_for_timeout(100)
    _, top, _, height = box(ed, '.tpw-link-form')
    assert top + height <= foot + 20, (top, height, foot)


@test(touch=PHONE)
def a_notice_is_above_the_keyboard(ed):
    ed.open()
    ed.js(KEYBOARD, 400)
    ed.js("document.getElementById('editor').dispatchEvent(new CustomEvent('tpw-upload-failed', { detail: { name: 'a.png' } }))")
    ed.page.wait_for_selector('.tpw-toast')
    _, top, _, height = box(ed, '.tpw-toast')
    assert top + height <= 400, (top, height)


# --- the find bar in a narrow window


def find_and_match(ed):
    """The foot of the find bar, and the top of the current match."""
    ed.page.wait_for_timeout(200)
    return ed.js("""(() => {
      const { res, index, el } = tpw.find;
      const match = tpw.view.highlights.rangeOf(res.starts[index], res.ends[index]).getBoundingClientRect();
      return [el.getBoundingClientRect().bottom, match.top];
    })()""")


@test(touch=PHONE)
def a_match_in_the_first_line_is_not_under_the_find_bar(ed):
    ed.open()
    ed.js('tpw.find.open({ replace: true })')
    ed.type('Treapwriter')
    bar, match = find_and_match(ed)
    assert match >= bar, (bar, match)
    padding = "document.getElementById('scroller').style.paddingTop"
    ed.js('tpw.find.close()')
    eq(ed.js(padding), '')


@test
def a_wide_window_keeps_the_text_where_it_is_beside_the_find_bar(ed):
    ed.open()
    top = "tpw.view.root.getBoundingClientRect().top"
    was = ed.js(top)
    ed.js('tpw.find.open({ replace: true })')
    eq(ed.js(top), was)


# --- room to hit


SMALL = """() => [...document.querySelectorAll('button, select, input, textarea')].filter((e) => !e.closest('.tpw-dom')).map((e) => {
  const { width, height } = e.getBoundingClientRect();
  return [e.dataset.cmd ?? e.dataset.action ?? e.className ?? e.id, Math.round(width), Math.round(height)];
}).filter(([, width, height]) => width && (height < 40 || width < 32))"""


@test(touch=PHONE)
def every_control_has_room_for_a_finger(ed):
    ed.open()
    if not ed.js("matchMedia('(pointer: coarse)').matches"):
        raise firefox.Unsupported('no coarse pointer')
    finger = Finger(ed)
    row = ed.leaf('Lists')
    ed.select(row['start'], row['start'] + 5)
    finger.tap_on('[data-cmd="more"]')
    eq(ed.js(SMALL), [], 'more')
    finger.tap_on('[data-cmd="color"]')
    eq(ed.js(SMALL), [], 'palette')
    ed.press('Escape')
    finger.tap_on('[data-cmd="link"]')
    eq(ed.js(SMALL), [], 'link form')
    ed.press('Escape')
    ed.js("tpw.comments.addComment('note', tpw.view.leaves[2].start, tpw.view.leaves[2].start + 5)")
    ed.page.wait_for_selector('.tpw-comment-card')
    eq(ed.js(SMALL), [], 'comment')
    ed.js('tpw.find.open({ replace: true })')
    eq(ed.js(SMALL), [], 'find')
    ed.js('tpw.find.close()')
    ed.js("document.querySelector('img.tpw-image').scrollIntoView({ block: 'center', behavior: 'instant' })")
    ed.page.wait_for_timeout(150)
    finger.tap_on('img.tpw-image')
    eq(ed.js(SMALL), [], 'picture')
    bring(ed, 'Role')
    finger.tap(*point(ed, 'Role', 2))
    eq(ed.js(SMALL), [], 'table')
    # The bar has its own place over the table.
    assert box(ed, '.tpw-table-toolbar')[1] + box(ed, '.tpw-table-toolbar')[3] <= box(ed, 'table')[1]


@test
def a_mouse_keeps_the_small_controls(ed):
    ed.open()
    eq(box(ed, '[data-cmd="bold"]')[3], 28)
    eq(ed.js("getComputedStyle(document.querySelector('table')).marginTop"), '34px')


# --- swipes


@test(touch=PHONE)
def a_swipe_scrolls_and_changes_nothing(ed):
    ed.open()
    finger = Finger(ed)
    finger.tap(*point(ed, 'Lists', 2))
    ed.js("""() => {
      const pos = tpw.view.leaves[1].start;
      tpw.comments.addComment('note', pos, pos + 4);
      tpw.view.setSelection(pos + 1);
    }""")
    ed.page.wait_for_selector('.tpw-comment-card')
    was = [ed.sel(), ed.leaves()]
    top = "document.getElementById('scroller').scrollTop"

    def swipe(x, y):
        before = ed.js(top)
        finger.swipe((x, y), (x, y - 90))
        assert ed.js(top) > before + 40, (x, y, before, ed.js(top))
        eq([ed.sel(), ed.leaves()], was)

    swipe(*finger.middle('.tpw-comment-card'))
    swipe(*point(ed, 'Bullets', 3))
    bring(ed, 'Role')
    swipe(*point(ed, 'Role', 2))
    ed.js("document.querySelector('img.tpw-image').scrollIntoView({ block: 'end', behavior: 'instant' })")
    ed.page.wait_for_timeout(150)
    swipe(*finger.middle('img.tpw-image'))


if __name__ == '__main__':
    run()
