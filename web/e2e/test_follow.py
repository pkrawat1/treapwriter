"""The caret stays in sight when something else on the page changes height
after an edit, and the page stays put when the caret is in sight anyway."""
from harness import test, eq, run
from test_scroll import PAGE_SCROLLS, caret, load, settle
from test_transactions import peer

LINES = '\n'.join(f'line {i}' for i in range(90))

PASTE = """(text) => {
  const dt = new DataTransfer();
  dt.setData('text/plain', text);
  document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}"""


def paste(ed):
    ed.js(PASTE, 'one\ntwo\nthree')


def undo(ed):
    ed.type('gone')
    ed.press('Mod+z')


def by_a_peer(ed):
    """Two lines come in above the caret, inside the window."""
    peer(ed, """(p) => {
      const at = p.blocks(0, p.blockCount()).find((b) => b.text === 'line 38').pos;
      p.applyEdit(at, at, 'one\\u2028two\\u2028', 7, 1);
    }""")
    ed.js('tpw.view.applyRemote(batch, false)')


EDITS = {
    'paste': paste,
    'typing': lambda ed: ed.type('typed'),
    'Enter': lambda ed: ed.press('Enter'),
    'undo': undo,
    'peer': by_a_peer,
}

# What changes height on its own, a while after the edit.
LATER = {
    'a bar below grows': "document.querySelector('.tpw-statusbar').style.height = '80px'",
    'a bar above grows': "document.querySelector('.tpw-fmt-row').style.height = '120px'",
    'a font arrives': "document.head.append(Object.assign(document.createElement('style'), { textContent: '#editor { line-height: 2.1 }' }))",
    'a picture above it arrives': """(() => {
      const p = tpw.view.leaves.find((r) => r.text === 'line 30').el;
      p.style.paddingTop = '90px';
    })()""",
}


def start(ed, windowed=False, css=''):
    """The caret on the last line the window shows whole."""
    ed.open()
    if css:
        ed.page.add_style_tag(content=css)
    if windowed:
        ed.js('tpw.view.virtualizeAbove = 50')
    load(ed, LINES)
    ed.caret('line 40', None)
    settle(ed)
    ed.js("""(() => {
      const s = document.getElementById('scroller');
      const v = tpw.view;
      const r = v.leaves.find((r) => r.text === 'line 40').el.getBoundingClientRect();
      s.scrollTop += r.bottom - s.getBoundingClientRect().bottom + 4;
    })()""")
    settle(ed)


def hidden_by(ed):
    """How much of the caret's line is out of the window."""
    c = caret(ed)
    return max(0, c['lo'] - c['top'], c['bottom'] - c['hi'])


def hidden_after(ed, **how):
    out = {}
    for later, js in LATER.items():
        for name, edit in EDITS.items():
            start(ed, **how)
            edit(ed)
            settle(ed)
            before = hidden_by(ed)
            ed.js(js)
            settle(ed)
            # A busy machine draws the next frame late.
            for _ in range(20):
                if not hidden_by(ed):
                    break
                settle(ed, 100)
            out[f'{name}, then {later}'] = (round(before), round(hidden_by(ed)))
    return {k: v for k, v in out.items() if v != (0, 0)}


@test
def what_changes_height_after_an_edit_does_not_hide_the_caret(ed):
    eq(hidden_after(ed), {})


@test
def nor_in_a_long_document_drawn_in_part(ed):
    eq(hidden_after(ed, windowed=True), {})


@test
def nor_where_the_page_itself_scrolls(ed):
    eq(hidden_after(ed, css=PAGE_SCROLLS), {})


@test
def a_smaller_window_keeps_the_caret_in_sight(ed):
    out = {}
    for css in ('', PAGE_SCROLLS):
        for windowed in (False, True):
            ed.page.set_viewport_size({'width': 1200, 'height': 900})
            start(ed, windowed, css)
            ed.type('typed')
            ed.page.set_viewport_size({'width': 1200, 'height': 700})
            settle(ed, 300)
            out['height', bool(css), windowed] = round(hidden_by(ed))
            # Narrower, the lines above it take up more room.
            load(ed, '\n'.join('a long line ' * 12 for _ in range(90)))
            ed.js('tpw.view.setSelection(tpw.view.leaves[30].start)')
            ed.page.set_viewport_size({'width': 420, 'height': 700})
            settle(ed, 300)
            out['width', bool(css), windowed] = round(hidden_by(ed))
    eq({k: v for k, v in out.items() if v}, {})


@test
def a_caret_in_sight_and_a_reader_elsewhere_stay_where_they_are(ed):
    top = "document.getElementById('scroller').scrollTop"
    for windowed in (False, True):
        for later, js in LATER.items():
            if 'picture' in later or 'font' in later:
                continue
            # In the middle of the window, nothing has to move.
            start(ed, windowed)
            ed.js(f'{top} += 300')
            settle(ed)
            ed.type('x')
            settle(ed)
            before = ed.js(top)
            ed.js(js)
            settle(ed)
            eq(ed.js(top), before, f'in sight, {later}, {windowed}')
        for later, js in LATER.items():
            # Typed, then scrolled on by hand to read further down.
            start(ed, windowed)
            ed.type('x')
            box = ed.page.locator('#scroller').bounding_box()
            ed.page.mouse.move(box['x'] + 300, box['y'] + 300)
            ed.page.mouse.wheel(0, 900)
            settle(ed, 500)
            assert hidden_by(ed) > 100
            ed.js(js)
            settle(ed)
            assert hidden_by(ed) > 100, f'pulled back, {later}, {windowed}'


@test
def a_change_above_the_window_leaves_the_line_with_the_caret_in_place(ed):
    for windowed in (False, True):
        for text in ('one\\u2028two\\u2028', 'x'):
            start(ed, windowed)
            ed.js("document.getElementById('scroller').scrollTop += 200")
            settle(ed)
            ed.type('x')
            settle(ed)
            y = caret(ed)['top']
            peer(ed, "(p) => { const at = p.blocks(3, 4)[0].pos; p.applyEdit(at, at, '%s', 7, 1); }" % text)
            ed.js('tpw.view.applyRemote(batch, false)')
            settle(ed)
            assert abs(caret(ed)['top'] - y) < 2, (windowed, text, caret(ed)['top'], y)


@test
def a_host_may_scroll_away_right_after_it_put_the_caret_somewhere(ed):
    # An outline that is clicked, say.
    for windowed in (False, True):
        start(ed, windowed)
        ed.js("""(() => {
          const b = document.getElementById('find-btn');
          b.addEventListener('click', (e) => {
            e.stopImmediatePropagation();
            tpw.view.focus();
            tpw.view.setSelection(tpw.view.leaves[0].start);
            document.getElementById('scroller').scrollTop = 900;
          }, { capture: true });
        })()""")
        ed.page.click('#find-btn')
        settle(ed)
        eq(ed.js("document.getElementById('scroller').scrollTop"), 900)


@test
def a_document_that_comes_into_a_blank_page_is_read_from_its_top(ed):
    # A file that is opened, or a shared document that arrives after the page.
    ed.open()
    ed.js("tpw.editor.load('', 0); tpw.view.refresh(); tpw.view.focus()")
    ed.caret('', 0)
    settle(ed)
    ed.js("""tpw.view.applyUntracked((e) => {
      const at = tpw.view.leaves[0].start;
      e.applyEdit(at, at, Array.from({ length: 150 }, (_, n) => `Line ${n}`).join('\\n'), 2, 1);
    })""")
    settle(ed)
    eq(ed.js("document.getElementById('scroller').scrollTop"), 0)


@test
def typing_while_the_window_still_scrolls_ends_with_the_caret_in_sight(ed):
    typing_into_a_scroll(ed)


@test
def and_so_it_does_on_a_busy_page(ed):
    typing_into_a_scroll(ed, busy=True)


def typing_into_a_scroll(ed, busy=False):
    out = {}
    for smooth in ('', '.tpw-scroller{scroll-behavior:smooth}'):
        for windowed in (False, True):
            for name in ('PageDown', 'PageUp', 'wheel down', 'wheel up'):
                start(ed, windowed, smooth)
                if busy:
                    # No scroll event comes for longer than one movement leaves
                    # between two.
                    ed.js("""void document.addEventListener('keydown', (e) => e.key === 'x' && setTimeout(() => {
                      const t = performance.now();
                      while (performance.now() - t < 130);
                    }), true)""")
                if name.startswith('wheel'):
                    box = ed.page.locator('#scroller').bounding_box()
                    ed.page.mouse.move(box['x'] + 300, box['y'] + 300)
                    ed.page.mouse.wheel(0, 700 if 'down' in name else -700)
                else:
                    ed.press(name)
                ed.page.wait_for_timeout(30)
                ed.type('x')
                settle(ed, 900)
                out[name, bool(smooth), windowed] = round(hidden_by(ed))
    eq({k: v for k, v in out.items() if v}, {})


if __name__ == '__main__':
    run()
