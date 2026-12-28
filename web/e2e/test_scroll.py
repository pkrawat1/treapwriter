"""Keeping the caret in view, focus, and clicks beside and below the text."""
from harness import test, eq, run, FIREFOX

SOFT = '\u2028'

# A page that scrolls as a whole: nothing between the text and the window
# scrolls by itself.
PAGE_SCROLLS = 'body{height:auto;display:block} .tpw-scroller{overflow:visible;height:auto}'


def load(ed, text):
    """Replaces the document with `text`, one paragraph per line."""
    ed.js("""(t) => {
      const v = tpw.view;
      v.setSelection(0, tpw.editor.len());
      tpw.editor.load(t, 1);
      v.refresh();
      v.setSelection(v.leaves[0].start);
      document.getElementById('scroller').scrollTop = 0;
    }""", text)


def settle(ed, ms=120):
    ed.page.wait_for_timeout(ms)


def caret(ed):
    """The caret's line and the part of the window its text shows in."""
    return ed.js("""(() => {
      const v = tpw.view;
      const leaf = v.leaves.find((r) => r.start <= v.sel.head && v.sel.head <= r.start + r.len);
      const r = v._caretRect(leaf, v.sel.head);
      const s = document.getElementById('scroller').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, lo: Math.max(0, s.top), hi: Math.min(innerHeight, s.bottom) };
    })()""")


def in_view(ed):
    c = caret(ed)
    assert c['top'] >= c['lo'] and c['bottom'] <= c['hi'], c
    return c


def scroll_top(ed):
    return ed.js("document.getElementById('scroller').scrollTop")


@test
def shift_enter_in_a_long_block_scrolls_by_a_line_not_the_block(ed):
    ed.open()
    lines = SOFT.join(f'line {i} \U0001F600' for i in range(90))
    load(ed, lines)
    ed.caret('line 0', 20)
    ed.press('Shift+Enter')
    ed.press('Shift+Enter')
    settle(ed)
    eq(scroll_top(ed), 0)
    top = in_view(ed)['top']
    # The caret is on the empty line it made, a line above the text after it.
    ed.press('Shift+Enter')
    down = in_view(ed)['top'] - top
    assert 15 < down < 40, down
    # At the end of the block, 90 lines down.
    ed.caret('line 0', None)
    for _ in range(3):
        ed.press('Shift+Enter')
        c = in_view(ed)
        assert c['bottom'] - c['top'] < 40, c


@test
def enter_keeps_the_caret_in_view_when_the_page_itself_scrolls(ed):
    ed.open()
    ed.page.add_style_tag(content=PAGE_SCROLLS)
    load(ed, 'first\nlast \U0001F600')
    ed.caret('last', None)
    for _ in range(45):
        ed.press('Enter')
    ed.type('end')
    settle(ed)
    assert ed.js('scrollY') > 0
    in_view(ed)
    ed.press('Mod+ArrowUp' if ed.js("/Mac/.test(navigator.platform)") else 'Mod+Home')
    settle(ed)
    in_view(ed)


@test
def every_box_around_the_text_scrolls_for_the_caret(ed):
    ed.open()
    # The editor's own box is half out of a page that scrolls too.
    ed.page.add_style_tag(content='body{height:auto;display:block} .tpw-editor{display:block} .tpw-scroller{margin-top:700px;height:500px;margin-bottom:900px}')
    load(ed, '\n'.join(f'paragraph {i}' for i in range(60)))
    ed.js('scrollTo(0, 0); tpw.view.focus()')
    ed.caret('paragraph 59', None)
    settle(ed)
    in_view(ed)
    assert ed.js('scrollY') > 0 and scroll_top(ed) > 0


@test
def the_page_alone_scrolls_to_a_caret_that_its_box_shows(ed):
    """The box is below the window, or half of it is."""
    ed.open()
    ed.page.add_style_tag(content='body{height:auto;display:block} .tpw-editor{display:block} .tpw-scroller{margin-top:700px;height:500px;margin-bottom:900px}')
    load(ed, '\n'.join(f'paragraph {i}' for i in range(60)))
    ed.caret('paragraph 30', None)
    settle(ed)
    ed.js("""(() => {
      const s = document.getElementById('scroller');
      const at = tpw.view.leaves.find((l) => l.el.textContent === 'paragraph 30').el.getBoundingClientRect().top;
      s.scrollTop += at - s.getBoundingClientRect().top - 350;
    })()""")
    settle(ed, 300)
    was = scroll_top(ed)
    for y in (0, 200):
        ed.js(f'scrollTo(0, {y})')
        settle(ed, 300)
        ed.type('x')
        settle(ed)
        in_view(ed)
        eq(scroll_top(ed), was)


@test
def the_caret_stays_in_view_when_the_host_zooms_or_scales_the_box_that_scrolls(ed):
    """A zoom control on the whole editor, or on the page it is in, makes the
    box that scrolls count in other pixels than the window does."""
    for style, where in [('zoom: 0.6', '#scroller'), ('zoom: 1.6', '#scroller'), ('zoom: 0.6', 'body'),
                         ('transform: scale(0.6); transform-origin: top left', '#scroller')]:
        ed.open()
        load(ed, '\n'.join(f'paragraph {i}' for i in range(150)))
        ed.js("([q, s]) => { document.querySelector(q).style.cssText += ';' + s; }", [where, style])
        ed.caret('paragraph 149', None)
        in_view(ed)
        for _ in range(8):
            ed.press('Enter')
        ed.type('x')
        in_view(ed)
        ed.caret('paragraph 70', 3)
        in_view(ed)
        ed.caret('paragraph 0', 3)
        ed.type('y')
        in_view(ed)


@test
def a_long_document_in_a_scrolling_page_renders_only_the_window(ed):
    ed.open()
    ed.page.add_style_tag(content=PAGE_SCROLLS)
    load(ed, '\n'.join(f'paragraph {i}' for i in range(5000)))
    settle(ed)
    ed.js('scrollTo(0, 60000)')
    settle(ed, 300)
    r = ed.js("""(() => {
      const on = tpw.view.leaves.filter((l) => { const b = l.el.getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight; });
      return { leaves: tpw.view.leaves.length, on: on.length, y: scrollY };
    })()""")
    assert r['leaves'] < 300 and r['on'] > 15, r


@test
def a_click_below_the_text_of_an_empty_document_takes_typing(ed):
    ed.open()
    load(ed, '')
    ed.js('document.activeElement.blur()')
    box = ed.js("(() => { const r = tpw.view.leaves[0].el.getBoundingClientRect(); return { x: r.left + 40, y: r.bottom }; })()")
    ed.page.mouse.click(box['x'], box['y'] + 340)
    ed.type('x')
    eq(ed.texts(), ['x'])


@test
def a_click_in_the_margin_goes_to_the_nearest_line(ed):
    ed.open()
    load(ed, 'one\ntwo \U0001F600\nthree')
    ed.js('document.activeElement.blur()')
    line = lambda t: ed.js("(t) => { const r = tpw.view.leaves.find((l) => l.text.startsWith(t)).el.getBoundingClientRect(); return { l: r.left, r: r.right, y: (r.top + r.bottom) / 2 }; }", t)
    page = ed.js("(() => { const r = document.getElementById('page').getBoundingClientRect(); return { l: r.left, r: r.right, b: r.bottom, t: r.top }; })()")
    two = ed.leaf('two')
    # Left and right of the page, then in the page's own margins.
    for x, off in [(page['l'] - 60, 0), (page['r'] + 60, two['len']), (page['l'] + 10, 0), (page['r'] - 10, two['len'])]:
        ed.js('document.activeElement.blur()')
        ed.page.mouse.click(x, line('two')['y'])
        eq(ed.sel(), {'anchor': two['start'] + off, 'head': two['start'] + off}, f'at x={x}')
        eq(ed.js('tpw.view.hasFocus()'), True)
    ed.page.mouse.click(page['l'] - 60, page['b'] - 40)
    three = ed.leaf('three')
    eq(ed.sel()['head'], three['start'] + three['len'], 'below the text is its end')
    ed.type('!')
    eq(ed.texts()[-1], 'three!')


@test
def a_long_document_in_a_zoomed_box_scrolls_to_where_the_scrollbar_says(ed):
    """A long document is drawn a window at a time, with room kept for the
    rest by heights the view measured. Measured in the window's pixels and
    kept in the box's own, they sent a pull of the scrollbar to another part
    of the text."""
    for style in ('zoom: 0.6', 'zoom: 1.6', 'transform: scale(0.6); transform-origin: top left'):
        ed.open()
        load(ed, '\n'.join(f'paragraph {i}' for i in range(3000)))
        ed.js("(s) => { document.getElementById('scroller').style.cssText += ';' + s; }", style)
        settle(ed, 300)
        for part in (0.5, 1):
            asked = ed.js("(f) => { const b = document.getElementById('scroller'); b.scrollTop = f * (b.scrollHeight - b.clientHeight); return b.scrollTop; }", part)
            settle(ed, 500)
            first, now = ed.js("""(() => {
              const box = document.getElementById('scroller');
              const top = box.getBoundingClientRect().top;
              const leaf = tpw.view.leaves.find((l) => l.el.getBoundingClientRect().bottom > top + 2);
              return [Number(leaf.text.split(' ')[1]), box.scrollTop];
            })()""")
            lo, hi = (1300, 1700) if part == 0.5 else (2900, 3000)
            assert lo <= first <= hi, f'{style}: at {part} of the way down the top line is paragraph {first}'
            assert abs(now - asked) < 400, f'{style}: asked for {asked}, now at {now}'


@test
def a_press_on_the_edge_of_a_zoomed_box_is_not_one_beside_the_text(ed):
    """The view takes presses beside the text and leaves the scrollbar its own,
    which it tells apart by where in the box the press is. Browsers without a
    window draw no scrollbars, so a border stands in for one here."""
    for zoom in (0.6, 1.25):
        ed.open()
        load(ed, '\n'.join(f'paragraph {i}' for i in range(150)))
        ed.js("(zoom) => { document.getElementById('scroller').style.cssText += `;zoom: ${zoom}; border-right: 20px solid gray`; }", zoom)
        ed.caret('paragraph 3', 2)
        before = ed.sel()
        line = ed.leaf('paragraph 5')
        box = ed.js("""(() => {
          const r = document.getElementById('scroller').getBoundingClientRect();
          const l = tpw.view.leaves.find((x) => x.text === 'paragraph 5').el.getBoundingClientRect();
          return { right: r.right, y: (l.top + l.bottom) / 2 };
        })()""")
        # Firefox itself puts the caret in the nearest line for a press on a
        # border, which it does not for one on a scrollbar.
        if not FIREFOX:
            ed.page.mouse.click(box['right'] - 4, box['y'])
            eq(ed.sel(), before, f'zoom {zoom}: a press on the edge')
        ed.page.mouse.click(box['right'] - 20 * zoom - 12, box['y'])
        eq(ed.sel()['head'], line['start'] + line['len'], f'zoom {zoom}: a press beside the line goes to its end')


@test
def focus_from_elsewhere_keeps_the_caret(ed):
    ed.open()
    load(ed, '\n'.join(f'paragraph \U0001F600 {i}' for i in range(120)))
    ed.js("""(() => {
      const i = document.createElement('input'); i.id = 'before';
      document.getElementById('scroller').before(i);
      tpw.log = [];
      tpw.view.onFocus = () => tpw.log.push('focus');
      tpw.view.onBlur = () => tpw.log.push('blur');
    })()""")
    r = ed.leaf('paragraph \U0001F600 100')
    ed.select(r['start'] + 3, r['start'] + 9)
    sel = ed.sel()
    ed.page.focus('#before')
    eq(ed.js("[tpw.view.hasFocus(), tpw.view.root.classList.contains('tpw-focused')]"), [False, False])
    ed.press('Tab')
    for _ in range(5):
        if ed.js('tpw.view.hasFocus()'):
            break
        ed.press('Tab')
    settle(ed)
    eq(ed.js("[tpw.view.hasFocus(), tpw.view.root.classList.contains('tpw-focused')]"), [True, True])
    eq(ed.sel(), sel)
    eq(ed.dom_sel(), sel)
    in_view(ed)
    # A script's focus(), read in the same task and typed into at once.
    ed.page.focus('#before')
    eq(ed.js('(() => { tpw.view.root.focus(); return tpw.view.getSelection(); })()'), sel)
    ed.type('X')
    eq(ed.js('tpw.view.leaves.find((l) => l.text.startsWith("parX")).text'), 'parX \U0001F600 100')
    eq(ed.js('tpw.log'), ['blur', 'focus', 'blur', 'focus'])


@test
def a_click_that_focuses_puts_the_caret_where_it_was_made(ed):
    ed.open()
    load(ed, 'one two\nthree four')
    ed.caret('three', None)
    ed.js('document.activeElement.blur()')
    p = ed.js("(() => { const r = tpw.view.leaves[0].el.getBoundingClientRect(); return { x: r.left + 1, y: r.top + r.height / 2 }; })()")
    ed.page.mouse.click(p['x'], p['y'])
    settle(ed)
    eq(ed.sel()['head'], ed.leaf('one')['start'])


@test
def selecting_everything_leaves_the_window_where_it_is(ed):
    ed.open()
    load(ed, '\n'.join(['A line of text.'] * 100))
    ed.js('tpw.view.focus()')
    scroller = "document.getElementById('scroller').scrollTop"
    at = ed.js(scroller)
    ed.press('Mod+a')
    ed.page.wait_for_timeout(100)
    sel = ed.sel()
    assert sel['head'] - sel['anchor'] > 1000, sel
    eq(ed.js(scroller), at)


if __name__ == '__main__':
    run()
