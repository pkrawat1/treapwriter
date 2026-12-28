"""Where the menus, palettes, popovers and bars go: all of each one can be
seen and pressed, at every width and near every edge."""
from harness import BASE, MOD, eq, run, test
from test_embed import mount, open_page

SIZES = [(1400, 900), (1000, 700), (700, 400), (390, 800), (390, 500)]
LINE = 'The committee met on Tuesday to review the budget and agreed on it. '
DOC = f'<h1>Report</h1><p>{LINE * 3}</p><p>{LINE}Some <s>struck words</s> and <a href="https://example.com/a/very/long/path">a link here</a>. {LINE}</p><p>{LINE * 3}</p><table><tr><td>one</td><td>two</td></tr><tr><td>three</td><td>four</td></tr></table>' + f'<p>{LINE * 4}</p>' * 8 + '<p>the very end</p>'

# What is wrong with the shown element `sel` names: a part of it that is
# outside the window or outside its own box, whose label does not fit, or that
# something else covers.
TROUBLE = """(sel) => {
  const el = [...document.querySelectorAll(sel)].find((e) => e.getClientRects().length);
  if (!el) return ['not shown'];
  const out = [];
  const box = el.getBoundingClientRect();
  for (const part of [el, ...el.querySelectorAll('button, input, select, a')]) {
    const r = part.getBoundingClientRect();
    if (!r.width) continue;
    const name = part === el ? sel : part.textContent.trim() || part.getAttribute('aria-label') || part.className;
    if (r.left < -0.5 || r.top < -0.5 || r.right > innerWidth + 0.5 || r.bottom > innerHeight + 0.5) out.push(`${name}: outside the window`);
    if (r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5) out.push(`${name}: outside its box`);
    if (part.nodeName === 'BUTTON' && part.scrollWidth > part.clientWidth + 1) out.push(`${name}: does not fit`);
    for (const x of [r.left + 6, r.right - 6]) {
      const hit = document.elementFromPoint(x, r.top + r.height / 2);
      // Firefox lays a scrollbar over the text for a moment after a scroll.
      const scrollbar = hit?.contains(el) && x > hit.getBoundingClientRect().right - 16;
      if (!el.contains(hit) && !scrollbar) out.push(`${name}: covered`);
    }
  }
  return [...new Set(out)];
}"""


def fits(ed, sel, note=''):
    eq(ed.js(TROUBLE, sel), [], f'{sel} {note}')


def select(ed, text, end=None, name='tpw'):
    """Selects `text`, or puts the caret `end` characters into it."""
    ed.js("""([text, end, name]) => {
      const { view } = window[name];
      const l = view.leaves.find((x) => (x.text ?? '').includes(text));
      const at = l.start + l.text.indexOf(text);
      view.focus();
      view.setSelection(end === null ? at : at + end, at + (end ?? text.length));
    }""", [text, end, name])


def load(ed, size=(1200, 900)):
    ed.page.set_viewport_size({'width': size[0], 'height': size[1]})
    ed.open()
    ed.js('(h) => tpw.ed.setHTML(h)', DOC)


def press_tool(ed, cmd):
    if not ed.page.is_visible(f'[data-cmd={cmd}]'):
        ed.page.click('[data-cmd=more]')
    ed.page.click(f'[data-cmd={cmd}]')


@test(backends=['wasm'])
def the_menus_of_the_toolbar_hold_their_entries_and_stay_in_the_window(ed):
    for size in SIZES:
        load(ed, size)
        select(ed, 'struck words')
        for cmd in ('color', 'highlight', 'line-spacing', 'text-direction'):
            press_tool(ed, cmd)
            fits(ed, '.tpw-tb-palette:not([hidden])', f'{cmd} at {size}')
            # The mouse leaves the focus in the text, and Escape works there.
            ed.press('Escape')
            eq(ed.js("document.querySelectorAll('.tpw-tb-palette:not([hidden])').length"), 0)
            if ed.js("!document.querySelector('.tpw-tb-more-menu').hidden"):
                fits(ed, '.tpw-tb-more-menu', str(size))
                ed.press('Escape')
            eq(ed.js("document.querySelector('.tpw-tb-more-menu').hidden"), True)
        eq(ed.js('tpw.view.hasFocus()'), True)


@test(backends=['wasm'])
def a_menu_the_overflow_menu_opens_is_at_its_button(ed):
    load(ed, (390, 700))
    ed.page.click('.tpw-overflow-btn')
    fits(ed, '.tpw-overflow-menu')
    eq(ed.js("[...document.querySelectorAll('.tpw-overflow-menu button')].filter((b) => b.getAttribute('aria-disabled') === 'true').map((b) => b.textContent)"), ['Comment'])
    ed.page.click('.tpw-overflow-menu button >> nth=0')
    fits(ed, '.tpw-popup-menu:not([hidden])')
    gap = ed.js("document.querySelector('.tpw-popup-menu:not([hidden])').getBoundingClientRect().top - document.querySelector('.tpw-overflow-btn').getBoundingClientRect().bottom")
    assert 0 <= gap < 8, gap
    ed.press('Escape')
    # With nothing in it to choose the menu has the focus, and draws no ring.
    ed.page.click('.tpw-sug-menu-btn')
    eq(ed.js("[document.activeElement.className.includes('tpw-popup-menu'), getComputedStyle(document.activeElement).outlineStyle]"), [True, 'none'])


@test(backends=['wasm'])
def a_popover_near_the_foot_of_the_text_goes_over_it(ed):
    for size in SIZES:
        load(ed, size)
        for text, end in (('a link here', 4), ('the very end', 4)):
            select(ed, text, end)
            if text == 'a link here':
                # The line with the link is the last one that shows.
                ed.js("""() => {
                  const line = document.querySelector('.tpw-dom a').getBoundingClientRect();
                  const sc = tpw.ed.ui.scroller;
                  sc.scrollTop += line.bottom + 4 - sc.getBoundingClientRect().bottom;
                }""")
                ed.page.wait_for_timeout(60)
                fits(ed, '.tpw-link-pop:not([hidden])', f'chip at {size}')
                # The toolbar's own menu goes over it.
                if ed.page.is_visible('[data-cmd=more]'):
                    ed.page.click('[data-cmd=more]')
                    fits(ed, '.tpw-tb-more-menu', f'over the chip at {size}')
                    ed.page.click('[data-cmd=more]')
            ed.press(f'{MOD}+k')
            ed.page.wait_for_timeout(60)
            fits(ed, '.tpw-link-pop:not([hidden])', f'form at {text}, {size}')
            ed.press('Escape')
            press_tool(ed, 'image')
            ed.page.wait_for_timeout(60)
            fits(ed, '.tpw-image-form:not([hidden])', f'at {text}, {size}')
            ed.press('Escape')


@test(backends=['wasm'])
def the_popover_of_an_image_fits_a_phone(ed):
    load(ed, (390, 700))
    select(ed, 'the very end', 0)
    ed.js("""() => {
      const c = document.createElement('canvas');
      c.width = 600; c.height = 300;
      c.getContext('2d').fillRect(0, 0, 600, 300);
      const { view } = tpw;
      tpw.ed.setHTML(`<p>before</p><p><img src="${c.toDataURL()}" alt="A black box"></p><p>after</p>`);
    }""")
    ed.page.wait_for_function("document.querySelector('.tpw-dom img')?.complete")
    ed.page.click('.tpw-dom img')
    fits(ed, '.tpw-image-tools:not([hidden])')


@test(backends=['wasm'])
def a_right_click_menu_shows_whole_in_a_short_window(ed):
    for size in SIZES + [(700, 260)]:
        load(ed, size)
        select(ed, 'four', 2)
        # The menu closes when the text scrolls, as it just has.
        ed.page.wait_for_timeout(60)
        ed.js("""() => {
          const cell = [...document.querySelectorAll('.tpw-dom td')].at(-1);
          const r = cell.getBoundingClientRect();
          cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.x + 20, clientY: r.y + 10 }));
        }""")
        if size[1] > 300:
            fits(ed, '.tpw-table-menu:not([hidden])', str(size))
        else:
            # Too short for all of it, so it scrolls.
            box = ed.js("(() => { const m = document.querySelector('.tpw-table-menu:not([hidden])'); const r = m.getBoundingClientRect(); return [r.top, innerHeight - r.bottom, m.scrollHeight - m.clientHeight]; })()")
            assert min(box) > 0, box
            ed.press('End')
            ed.page.wait_for_timeout(60)
            eq(ed.js("document.querySelector('.tpw-table-menu').hidden"), False)
        ed.press('Escape')


@test(backends=['wasm'])
def the_text_a_link_goes_on_stays_marked_and_the_chip_makes_way(ed):
    load(ed)
    select(ed, 'struck words')
    ed.press(f'{MOD}+k')
    if ed.js("typeof CSS !== 'undefined' && Boolean(CSS.highlights)"):
        marked = "[...CSS.highlights].filter(([k]) => k.endsWith('link-pending')).map(([, v]) => [...v].map(String).join())"
        eq(ed.js(marked), ['struck words'])
        ed.press('Escape')
        eq(ed.js(marked), [])
    else:
        ed.press('Escape')
    select(ed, 'a link here', 4)
    ed.page.wait_for_selector('.tpw-link-chip')
    ed.press(f'{MOD}+f')
    eq(ed.page.is_visible('.tpw-link-chip'), False)
    ed.press('Escape')
    select(ed, 'a link here', 4)
    eq(ed.page.is_visible('.tpw-link-chip'), True)


@test(backends=['wasm'])
def the_find_bar_has_room_to_type_and_never_covers_the_match(ed):
    for size in SIZES:
        load(ed, size)
        ed.press(f'{MOD}+f')
        ed.js('tpw.find.open({ replace: true })')
        fits(ed, '.tpw-find', str(size))
        width = ed.js("document.querySelector('.tpw-find-input').getBoundingClientRect().width")
        assert width >= 100, (size, width)
        ed.page.fill('.tpw-find-input', 'budget')
        ed.page.wait_for_function('tpw.find.res && !tpw.find._run && tpw.find.index >= 0')
        for _ in range(6):
            ed.page.click('.tpw-find-next')
            ed.page.wait_for_timeout(120)
            under = ed.js("""(() => {
              const { res, index, view, el } = tpw.find;
              const r = view.highlights.rangeOf(res.starts[index], res.ends[index]).getBoundingClientRect();
              return r.top - el.getBoundingClientRect().bottom;
            })()""")
            assert under >= 0, (size, under)


def in_a_dialog(ed, modal):
    """An editor in a dialog: the browser's own, or a box moved with a transform."""
    ed.js("""(modal) => {
      const box = document.createElement(modal ? 'dialog' : 'div');
      box.id = 'dialog';
      box.style.cssText = 'width: 600px; height: 460px; padding: 0; background: #fff'
        + (modal ? '' : '; position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%)');
      const host = box.appendChild(document.createElement('div'));
      host.id = 'inside';
      host.style.height = '100%';
      document.body.append(box);
      if (modal) box.showModal();
    }""", modal)
    mount(ed, f"doc: {{ html: {DOC!r} }}", parent='inside')
    ed.js('tpw.focus()')


@test
def menus_and_notices_show_over_a_dialog_that_holds_the_editor(ed):
    open_page(ed)
    in_a_dialog(ed, True)
    on_top = """(selector) => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return Boolean(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(selector));
    }"""
    ed.js("tpw.view.setCaret(tpw.view.leaves.find((r) => r.text === 'one').start)")
    # The page hears of that scroll with the next frame, and a scroll closes the menu.
    ed.js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')
    x, y = ed.js("(() => { const r = tpw.view.root.querySelector('td').getBoundingClientRect(); return [r.x + 10, r.y + 10]; })()")
    ed.page.mouse.click(x, y, button='right')
    eq(ed.js(on_top, '.tpw-table-menu'), True)
    ed.page.mouse.click(x, y)
    ed.js("tpw.view.root.dispatchEvent(new CustomEvent('tpw-upload-failed', { detail: { name: 'a.png' } }))")
    eq(ed.js(on_top, '.tpw-toast'), True)
    ed.js('tpw.destroy()')
    eq(ed.js("document.querySelectorAll('.tpw-table-menu, .tpw-toast, .tpw-popup-menu').length"), 0)


@test
def the_find_bar_is_at_the_text_in_a_dialog_moved_with_a_transform(ed):
    open_page(ed)
    in_a_dialog(ed, False)
    ed.js('tpw.ui.find.open()')
    right, top = ed.js("""() => {
      const bar = document.querySelector('.tpw-find:not([hidden])').getBoundingClientRect();
      const text = tpw.ui.scroller.getBoundingClientRect();
      return [Math.round(text.right - bar.right), Math.round(bar.top - text.top)];
    }""")
    assert 0 <= right < 30 and 0 <= top < 20, (right, top)
    ed.js('tpw.destroy()')


@test
def the_find_bar_is_at_the_text_of_the_editor_that_opened_it(ed):
    open_page(ed)
    corner = """() => {
      const bar = document.querySelector('.tpw-find:not([hidden])').getBoundingClientRect();
      const text = tpw.ui.scroller.getBoundingClientRect();
      return [Math.round(text.right - bar.right), Math.round(bar.top - text.top), bar.left];
    }"""
    ed.page.add_style_tag(content='#host { width: 600px; }')
    mount(ed, f"doc: {{ html: {DOC!r} }}")
    ed.js('tpw.ui.find.open()')
    right, top, _ = ed.js(corner)
    assert 0 <= right < 30 and 0 <= top < 20, (right, top)
    ed.js('tpw.destroy()')
    # An editor that grows has the page scroll to the match.
    ed.page.add_style_tag(content='#host { width: 300px; height: auto; }')
    mount(ed, f"doc: {{ html: {DOC!r} }}")
    ed.js('tpw.ui.find.open()')
    assert ed.js(corner)[2] >= 0
    ed.page.fill('.tpw-find-input', 'the very end')
    ed.page.wait_for_function("""() => {
      const r = [...document.querySelectorAll('.tpw-dom p')].at(-1).getBoundingClientRect();
      return r.top > document.querySelector('.tpw-find:not([hidden])').getBoundingClientRect().bottom && r.bottom < innerHeight;
    }""")


@test
def the_room_for_the_find_bar_stays_the_same_as_the_page_scrolls(ed):
    open_page(ed)
    ed.page.add_style_tag(content='#host { width: 300px; height: auto; }')
    mount(ed, f"doc: {{ html: {DOC!r} }}")
    ed.js('tpw.ui.find.open()')
    height = '() => document.documentElement.scrollHeight'
    was = ed.js(height)
    for _ in range(3):
        ed.js('scrollBy(0, 200)')
        ed.js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')
    eq(ed.js(height), was)


@test
def a_narrow_toolbar_keeps_its_buttons_apart(ed):
    open_page(ed)
    for width in (240, 300, 390, 600):
        ed.page.add_style_tag(content=f'#host {{ width: {width}px; }}')
        mount(ed, "doc: '<p>one</p>', suggestions: true, comments: { user: { id: 'you', name: 'You' } }")
        over = ed.js("""() => {
          const row = document.querySelector('#host .tpw-fmt-row').getBoundingClientRect();
          const parts = [...document.querySelectorAll('#host .tpw-fmt-row :is(button, select)')].filter((b) => b.getClientRects().length).map((b) => [b.getAttribute('aria-label') || b.textContent, b.getBoundingClientRect()]);
          const out = parts.filter(([, r]) => r.right > row.right || r.left < row.left).map(([n]) => n);
          for (const [i, [a, p]] of parts.entries()) for (const [b, q] of parts.slice(i + 1)) if (p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - 1 && q.top < p.bottom - 1) out.push(`${a} on ${b}`);
          return out;
        }""")
        eq(over, [], str(width))
        ed.js('tpw.destroy()')


@test
def the_type_of_the_host_page_stays_out_of_the_editor(ed):
    css = """body { font: 18px/2 cursive; letter-spacing: 1px; text-indent: 1em; }
      p { text-indent: 2em; } h1 { text-transform: uppercase; } button { text-transform: uppercase; letter-spacing: 2px; }"""
    look = """() => [...document.querySelectorAll('#host .tpw-dom *, #host .tpw-toolbar :is(button, select)')].map((e) => {
      const s = getComputedStyle(e);
      return [e.nodeName, ...['fontFamily', 'fontSize', 'lineHeight', 'letterSpacing', 'textIndent', 'textTransform'].map((k) => s[k])].join(' ');
    })"""
    seen = []
    for style in ('/**/', css):
        open_page(ed)
        ed.page.add_style_tag(content=style)
        mount(ed, "doc: '<h1>Title</h1><p>one</p><ul><li>two</li></ul>', suggestions: true")
        seen.append(ed.js(look))
        if style == css:
            eq(ed.js("""[...document.querySelectorAll('#host .tpw-toolbar select')].filter((s) => s.getClientRects().length && parseFloat(getComputedStyle(s).lineHeight) > s.clientHeight).length"""), 0)
    eq([p for p in zip(*seen) if p[0] != p[1]], [])


@test(backends=['wasm'])
def a_comment_in_a_narrow_column_keeps_its_buttons(ed):
    ed.page.set_viewport_size({'width': 390, 'height': 800})
    ed.page.goto(f'{BASE}/dom-collab.html')
    ed.page.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    ed.js("""(() => { const { view } = [...tpwc.clients.values()][0];
      const l = view.leaves[1]; view.focus(); view.setSelection(l.start, l.start + 10); })()""")
    ed.press(f'{MOD}+Alt+KeyM')
    ed.type('Is this right?')
    ed.press(f'{MOD}+Enter')
    ed.page.wait_for_selector('.tpw-comment-card .tpw-cc-head')
    fits(ed, '.tpw-comment-card:has(.tpw-cc-head)')


ROWS = ''.join(f'<tr><td>r{r}a</td><td>r{r}b</td></tr>' for r in range(40))
TALL = '<br>'.join(f'line {i}' for i in range(60))
# Where the table bar is: whether all of it shows, below the toolbar and over
# the table, and how much of the row holding the caret it covers.
BAR = """() => {
  const bar = document.querySelector('.tpw-table-toolbar:not([hidden])').getBoundingClientRect();
  const { view, ui } = tpw;
  const leaf = view._leafRowAt(view.sel.head);
  const row = leaf.el.closest('tr').getBoundingClientRect();
  const table = leaf.el.closest('table').getBoundingClientRect();
  const top = Math.max(0, ui.scroller.getBoundingClientRect().top);
  const over = (r) => Math.max(0, Math.min(bar.bottom, r.bottom) - Math.max(bar.top, r.top));
  const line = view._caretRect(leaf, view.sel.head);
  return { shows: bar.top >= top && bar.bottom <= innerHeight, beside: bar.bottom <= table.bottom + bar.height + 8, row: over(row), line: over(line) };
}"""


def caret_at(ed, text):
    ed.js('(text) => { const l = tpw.view.leaves.find((x) => x.text.includes(text)); tpw.view.focus(); tpw.view.setCaret(l.start + l.text.indexOf(text)); }', text)
    ed.page.wait_for_timeout(60)


@test
def the_table_bar_stays_in_reach_beside_a_tall_table(ed):
    open_page(ed)
    ed.page.set_viewport_size({'width': 800, 'height': 600})
    # In an editor that scrolls, and in one that grows and has the page scroll.
    for css in ('#host { width: 700px; height: 500px; }', '#host { width: 700px; height: auto; }'):
        ed.page.add_style_tag(content=css)
        mount(ed, f"doc: {{ html: '<p>above</p><table>{ROWS}</table><p>below</p>' }}")
        caret_at(ed, 'r20a')
        eq(ed.js(BAR), {'shows': True, 'beside': True, 'row': 0, 'line': 0}, css)
        # The row being edited goes up behind where the bar was.
        row = "[...document.querySelectorAll('tr')][20].getBoundingClientRect()"
        top = ed.js('Math.max(0, tpw.ui.scroller.getBoundingClientRect().top)')
        for gone in (60, 25, 10, 0, -10, -25, -40, -200):
            by = ed.js(f'{row}.top') - top - gone
            ed.js("""(by) => {
              for (const el of [tpw.ui.scroller, document.scrollingElement]) if (el.scrollHeight > el.clientHeight + 1) { el.scrollTop += by; break; }
            }""", by)
            ed.page.wait_for_timeout(60)
            eq(ed.js(BAR), {'shows': True, 'beside': True, 'row': 0, 'line': 0}, (css, gone))
        # Coming from below, line by line.
        caret_at(ed, 'r30a')
        for _ in range(28):
            ed.press('ArrowUp')
        ed.page.wait_for_timeout(60)
        eq(ed.js(BAR), {'shows': True, 'beside': True, 'row': 0, 'line': 0}, css)
        # A row taller than the window leaves no other place: not over the line.
        ed.js('tpw.destroy()')
        mount(ed, f"doc: {{ html: '<table><tr><td>{TALL}</td></tr></table><p>below</p>' }}")
        caret_at(ed, 'line 40')
        for _ in range(30):
            ed.press('ArrowUp')
            ed.page.wait_for_timeout(20)
            at = ed.js(BAR)
            eq((at['shows'], at['line']), (True, 0), (css, ed.sel()))
        ed.js('tpw.destroy()')


if __name__ == '__main__':
    run()
