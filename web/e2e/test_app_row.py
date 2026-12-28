"""The dom.html page row collapses below 760px: links into a select, buttons
into an overflow menu, and the page never scrolls sideways."""
from harness import test, eq, run

OVERFLOW = "(() => { const el = document.scrollingElement; return el.scrollWidth - innerWidth; })()"
VISIBLE = "(s) => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; }"


def at_width(ed, width):
    ed.page.set_viewport_size({'width': width, 'height': 800})
    ed.open()


@test
def wide_rows_keep_links_and_buttons(ed):
    for width in (760, 1211):
        at_width(ed, width)
        assert ed.js(VISIBLE, '.tpw-app-row .tpw-nav'), width
        assert ed.js(VISIBLE, '#table-btn') and ed.js(VISIBLE, '#find-btn') and ed.js(VISIBLE, '#big-btn'), width
        assert not ed.js(VISIBLE, '.tpw-nav-select') and not ed.js(VISIBLE, '.tpw-overflow-btn'), width
        assert ed.js(OVERFLOW) <= 0, f'{width}px scrolls sideways by {ed.js(OVERFLOW)}'
        row = ed.js("document.querySelector('.tpw-app-row').getBoundingClientRect().height")
        assert row < 50, f'{width}px page row wrapped ({row}px tall)'


@test
def the_mode_can_be_picked_at_every_width(ed):
    for width in (320, 375, 480, 600, 759, 760, 1000):
        at_width(ed, width)
        assert ed.js(VISIBLE, '.tpw-mode-select') and ed.js(VISIBLE, '.tpw-sug-menu-btn'), width
        row = ed.js("(() => { const r = document.querySelector('.tpw-app-row'); return [r.scrollWidth - r.clientWidth, r.offsetHeight < 50]; })()")
        eq(row, [0, True], f'{width}px')
        # Neither runs into what is beside it.
        boxes = ed.js("[...document.querySelector('.tpw-app-row').children].map((c) => c.getBoundingClientRect()).filter((r) => r.width).map((r) => [r.left, r.right])")
        assert all(a[1] <= b[0] for a, b in zip(boxes, boxes[1:])), (width, boxes)
    at_width(ed, 375)
    ed.page.select_option('.tpw-mode-select', 'suggest')
    eq(ed.js('tpw.view.mode'), 'suggest')


@test
def narrow_row_uses_a_select_and_an_overflow_menu(ed):
    at_width(ed, 375)
    assert ed.js(OVERFLOW) <= 0, f'scrolls sideways by {ed.js(OVERFLOW)}'
    assert not ed.js(VISIBLE, '.tpw-app-row .tpw-nav')
    assert not ed.js(VISIBLE, '#table-btn')
    assert ed.js(VISIBLE, '.tpw-nav-select') and ed.js(VISIBLE, '.tpw-overflow-btn')
    eq(ed.js("[...document.querySelectorAll('.tpw-nav-select option')].map((o) => o.textContent)"),
       ['DOM editor', 'DOM collab', 'Canvas (perf)', 'Canvas collab'])
    eq(ed.js("document.querySelector('.tpw-nav-select').value"), 'dom.html')
    row = ed.js("document.querySelector('.tpw-app-row').getBoundingClientRect().height")
    assert row < 50, f'page row wrapped ({row}px tall)'
    # The overflow menu forwards to the real buttons and works by keyboard.
    assert ed.js("document.querySelector('.tpw-overflow-menu').hidden")
    ed.page.click('.tpw-overflow-btn')
    eq(ed.js("document.querySelector('.tpw-overflow-btn').getAttribute('aria-expanded')"), 'true')
    eq(ed.js("document.activeElement.textContent"), 'File')
    box = ed.js("document.querySelector('.tpw-overflow-menu').getBoundingClientRect().toJSON()")
    assert box['left'] >= 0 and box['right'] <= 375, box
    ed.press('Escape')
    assert ed.js("document.querySelector('.tpw-overflow-menu').hidden")
    eq(ed.js("document.activeElement.className"), 'tpw-overflow-btn')
    tables = ed.js("document.querySelectorAll('#editor > table').length")
    ed.press('Enter')
    ed.press('ArrowDown')
    eq(ed.js("document.activeElement.textContent"), 'Insert table')
    ed.press('Home')
    eq(ed.js("document.activeElement.textContent"), 'File')
    ed.press('ArrowDown')
    ed.press('Enter')
    eq(ed.js("document.querySelectorAll('#editor > table').length"), tables + 1, 'Insert table ran')
    ed.page.click('.tpw-overflow-btn')
    for _ in range(3):
        ed.press('ArrowDown')
    eq(ed.js("document.activeElement.textContent"), 'Find')
    ed.press('Enter')
    assert ed.page.is_visible('.tpw-find .tpw-find-input'), 'Find opened'
    assert ed.js(OVERFLOW) <= 0


@test(backends=['wasm'])
def narrow_viewport_select_navigates(ed):
    at_width(ed, 375)
    ed.page.select_option('.tpw-nav-select', 'dom-collab.html')
    ed.page.wait_for_url('**/dom-collab.html')


if __name__ == '__main__':
    run()
