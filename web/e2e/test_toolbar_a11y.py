"""Toolbar layout (one row, overflow menu, keyboard), the collab columns'
toolbars, the demo pages' navigation, and what assistive tech sees."""
from harness import test, eq, run, BASE

WIDTHS = [1211, 1024, 768]


def layout(ed):
    """Rows the visible top-level groups sit on, and how many overflowed."""
    return ed.js("""(() => {
      const host = document.getElementById('format-toolbar');
      const tops = new Set();
      let groups = 0;
      for (const g of host.querySelectorAll(':scope > .tpw-tb-group')) {
        groups++;
        const r = g.getBoundingClientRect();
        tops.add(Math.round(r.top));
      }
      const more = host.querySelector('.tpw-tb-more');
      const hr = host.getBoundingClientRect();
      const last = [...host.querySelectorAll(':scope > .tpw-tb-group, :scope > .tpw-tb-more:not([hidden])')].pop().getBoundingClientRect();
      return { rows: tops.size, inRow: groups, moreShown: !more.hidden,
               fits: last.right <= hr.right + 1, hostH: hr.height, docW: document.documentElement.scrollWidth,
               innerW: window.innerWidth };
    })()""")


@test(backends=['wasm'])
def toolbar_one_row_at_widths(ed):
    out = {}
    for w in WIDTHS:
        ed.page.set_viewport_size({'width': w, 'height': 900})
        ed.open()
        ed.page.wait_for_function("document.querySelector('.tpw-tb-group')")
        ed.page.wait_for_timeout(150)
        lay = layout(ed)
        eq(lay['rows'], 1, f'{w}px: groups share one row {lay}')
        assert lay['fits'], f'{w}px: nothing hangs past the row {lay}'
        assert lay['hostH'] < 45, f'{w}px: toolbar is a single row tall {lay}'
        assert lay['docW'] <= lay['innerW'], f'{w}px: no horizontal page scroll {lay}'
        out[w] = lay['inRow']
    assert out[768] < out[1211] or out[1211] < 6, f'narrower shows fewer groups {out}'
    assert out[768] < 6, 'the 768px row collapses something into the menu'
    return out


def in_row(ed, bar='#format-toolbar'):
    """The controls that show without opening the menu, in the order they stand."""
    return ed.js("""(bar) => [...document.querySelectorAll(`${bar} > .tpw-tb-group :is(button, select)[data-cmd], ${bar} > .tpw-tb-group select`)]
      .map((c) => c.dataset.cmd ?? 'style')""", bar)


@test(backends=['wasm'])
def a_narrow_row_keeps_what_is_used_most(ed):
    used = {'bold', 'italic', 'underline', 'list-bullet', 'list-ordered'}
    seen = []
    for w in (1300, 1000, 850, 700, 560):
        ed.page.set_viewport_size({'width': w, 'height': 900})
        ed.open()
        ed.page.wait_for_timeout(150)
        row = in_row(ed)
        assert used <= set(row) or not {'font', 'size', 'link', 'table', 'comment', 'align-left'} & set(row), (w, row)
        seen.append(row)
    assert used <= set(seen[3]), seen[3]
    assert 'font' in seen[0] and 'font' not in seen[3], seen
    # What is left stands in the order it has on a wide page.
    for row in seen:
        eq(row, [c for c in seen[0] if c in row])
    # So does an editor on another page, with everything it can have.
    ed.page.set_viewport_size({'width': 1200, 'height': 900})
    ed.page.goto(f'{BASE}/e2e/embed.html')
    ed.page.wait_for_function('window.treapwriter')
    ed.js("(async () => { window.tpw = await treapwriter.createEditor({ parent: document.getElementById('host'), comments: true, suggestions: true, doc: '<p>a</p>' }); })()")
    ed.page.wait_for_timeout(200)
    assert used <= set(in_row(ed, '#host .tpw-fmt-toolbar')), in_row(ed, '#host .tpw-fmt-toolbar')


@test(backends=['wasm'])
def overflow_menu_works_and_keyboard(ed):
    ed.page.set_viewport_size({'width': 768, 'height': 900})
    ed.open()
    ed.page.wait_for_timeout(200)
    assert layout(ed)['moreShown'], 'more button appears when narrow'
    btn = ed.page.locator('#format-toolbar .tpw-tb-more-btn')
    eq(btn.get_attribute('aria-expanded'), 'false')
    eq(btn.get_attribute('aria-haspopup'), 'true')
    # Controls in the closed menu are not reachable or visible.
    assert not ed.page.locator('#format-toolbar [data-cmd="align-center"]').is_visible()
    btn.click()
    eq(btn.get_attribute('aria-expanded'), 'true')
    center = ed.page.locator('#format-toolbar .tpw-tb-more-menu [data-cmd="align-center"]')
    assert center.is_visible()
    ed.caret('Treapwriter DOM view', None)
    center.click()
    eq(ed.js("tpw.view.leaves[0].attrs.align"), 'center', 'menu control formats the document')
    eq(btn.get_attribute('aria-expanded'), 'false', 'menu closes after a choice')
    assert ed.js('document.activeElement === document.getElementById("editor")'), 'focus returns to the text'

    # Alt+F10 reaches the toolbar, arrows walk it, Escape closes the menu then leaves.
    ed.js('tpw.view.focus()')
    ed.press('Alt+F10')
    eq(ed.js('document.activeElement.closest("#format-toolbar") !== null'), True, 'Alt+F10 focuses the toolbar')
    ed.page.locator('#format-toolbar [data-cmd="bold"]').focus()
    ed.press('ArrowRight')
    eq(ed.js('document.activeElement.getAttribute("aria-label")'), 'Italic', 'arrows walk the controls')
    btn.focus()
    ed.press('Enter')
    eq(btn.get_attribute('aria-expanded'), 'true', 'Enter opens the menu from the keyboard')
    ed.press('Escape')
    eq(btn.get_attribute('aria-expanded'), 'false')
    eq(ed.js('document.activeElement.classList.contains("tpw-tb-more-btn")'), True, 'Escape closes the menu and stays on the button')
    ed.press('Escape')
    assert ed.js('document.activeElement === document.getElementById("editor")')


@test
def arrow_keys_move_between_the_buttons_of_the_table_bar(ed):
    ed.open()
    cell = ed.js("(() => { const r = tpw.view.leaves.find((r) => r.depth > 0); return [r.start, r.start + r.len]; })()")
    ed.select(cell[1], cell[1])
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
    shown = ed.js("""[...document.querySelectorAll('.tpw-table-toolbar button')].filter((b) => !b.hidden && !b.disabled)
      .map((b) => b.dataset.action)""")
    at = "document.activeElement.dataset.action"
    ed.page.focus(f'.tpw-table-toolbar [data-action="{shown[0]}"]')
    seen = []
    for _ in shown:
        ed.press('ArrowRight')
        seen.append(ed.js(at))
    eq(seen, shown[1:] + shown[:1], 'on through all of them and round')
    ed.press('ArrowLeft')
    eq(ed.js(at), shown[-1])
    ed.press('Escape')
    eq(ed.js("document.activeElement === tpw.view.root"), True)
    eq(ed.sel(), {'anchor': cell[1], 'head': cell[1]})


@test(backends=['wasm'])
def widening_restores_groups(ed):
    ed.page.set_viewport_size({'width': 768, 'height': 900})
    ed.open()
    ed.page.wait_for_timeout(200)
    narrow = layout(ed)['inRow']
    ed.page.set_viewport_size({'width': 1600, 'height': 900})
    ed.page.wait_for_timeout(250)
    lay = layout(ed)
    assert lay['inRow'] > narrow, lay
    assert not lay['moreShown'], 'wide enough: no more button'
    eq(lay['rows'], 1)


@test(backends=['wasm'])
def pages_nav_and_index_redirect(ed):
    ed.page.goto(f'{BASE}/index.html?backend=mock')
    ed.page.wait_for_function('window.tpw && window.tpw.ready', timeout=15000)
    assert ed.page.url.split('?')[0].endswith('/dom.html'), ed.page.url
    eq(ed.js('tpw.backend'), 'mock', 'query string survives the redirect')
    links = ed.js("[...document.querySelectorAll('nav.tpw-nav a')].map((a) => [a.getAttribute('href'), a.getAttribute('aria-current')])")
    eq([l[0] for l in links], ['dom.html', 'dom-collab.html', 'canvas.html', 'collab.html'])
    eq(links[0][1], 'page')
    ed.page.goto(f'{BASE}/canvas.html?backend=mock')
    ed.page.wait_for_selector('#editor')
    eq(ed.js("document.querySelector('nav.tpw-nav a[aria-current]').getAttribute('href')"), 'canvas.html')
    ed.page.goto(f'{BASE}/')
    ed.page.wait_for_function('window.tpw && window.tpw.ready', timeout=15000)


@test(backends=['wasm'])
def collab_columns_have_toolbars(ed):
    ed.page.goto(f'{BASE}/dom-collab.html')
    ed.page.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    eq(ed.js("document.querySelectorAll('.collab-client .tpw-fmt-toolbar').length"), 2, 'one toolbar per column')
    for w in [*WIDTHS, 620]:
        ed.page.set_viewport_size({'width': w, 'height': 900})
        ed.page.wait_for_timeout(200)
        rows = ed.js("""[...document.querySelectorAll('.collab-client .tpw-fmt-toolbar')].map((h) => {
          const tops = new Set([...h.querySelectorAll(':scope > .tpw-tb-group')].map((g) => Math.round(g.getBoundingClientRect().top)));
          return [tops.size, h.getBoundingClientRect().height];
        })""")
        for n, h in rows:
            assert n <= 1 and h < 45, f'{w}px: each column toolbar is one row {rows}'
        # The Comment button is the page's own, and has to be given room too.
        cut = ed.js("""[...document.querySelectorAll('.collab-client .tpw-fmt-toolbar')].flatMap((h) =>
          [...h.children].filter((c) => c.scrollWidth > c.clientWidth + 1 || c.getBoundingClientRect().right > h.getBoundingClientRect().right + 1)
            .map((c) => [c.className, c.clientWidth, c.scrollWidth]))""")
        eq(cut, [], f'{w}px: every control in the row shows whole')
        bold = ed.js("[...document.querySelectorAll('.collab-client .tpw-fmt-toolbar > .tpw-tb-group [data-cmd=bold]')].length")
        eq(bold, 2, f'{w}px: Bold stays in both rows')
    # Bold in Bob's column formats Bob's text only, then reaches Alice.
    ed.page.set_viewport_size({'width': 1600, 'height': 900})
    ed.page.wait_for_timeout(200)
    ed.js("""(() => { const v = tpwc.clients.get('bob').view; const r = v.leaves.find((r) => r.text.startsWith('Collaborating'));
      v.focus(); v.setSelection(r.start, r.start + 5); })()""")
    ed.page.locator('.collab-client[data-client="bob"] [data-cmd="bold"]').click()
    eq(ed.page.locator('.collab-client[data-client="bob"] [data-cmd="bold"]').get_attribute('aria-pressed'), 'true')
    eq(ed.page.locator('.collab-client[data-client="alice"] [data-cmd="bold"]').get_attribute('aria-pressed'), 'false')
    ed.page.wait_for_function('tpwc.converged()', timeout=10000)
    eq(ed.js("tpwc.clients.get('alice').view.root.querySelector('b, strong') !== null"), True, 'the mark synced to Alice')


@test(backends=['wasm'])
def accessibility_tree(ed):
    ed.open('sample=formatting')
    # Task items are checkboxes with their state.
    ax = ed.js("""(() => [...document.querySelectorAll('#editor li[data-kind="14"]')]
      .map((li) => [li.textContent.slice(0, 12), li.getAttribute('role'), li.getAttribute('aria-checked')]))()""")
    assert len(ax) >= 2, ax
    eq(ax[0][1:], ['checkbox', 'true'])
    eq(ax[1][1:], ['checkbox', 'false'])
    # Through the browser's real accessibility tree.
    cdp = ed.page.context.new_cdp_session(ed.page)
    nodes = cdp.send('Accessibility.getFullAXTree')['nodes']

    def props(n):
        return {p['name']: p['value'].get('value') for p in n.get('properties', [])}
    boxes = [n for n in nodes if n.get('role', {}).get('value') == 'checkbox']
    checked = sorted(str(props(n).get('checked')) for n in boxes)
    assert 'true' in checked and 'false' in checked, checked
    # The document is a labelled multiline textbox.
    tb = [n for n in nodes if n.get('role', {}).get('value') == 'textbox' and n.get('name', {}).get('value') == 'Document']
    assert tb, 'textbox named Document'
    p = props(tb[0])
    eq(p.get('multiline'), True)
    # Links are announced as links.
    links = [n for n in nodes if n.get('role', {}).get('value') == 'link' and 'link' in n.get('name', {}).get('value', '')]
    assert links, 'the document link is a link in the tree'
    # Toggling a task updates the announced state.
    ed.js("document.querySelector('#editor li[data-kind=\"14\"][data-checked=\"false\"]')?.scrollIntoView()")
    ed.caret('Open task', None)
    ed.press('Mod+Enter')
    eq(ed.js("[...document.querySelectorAll('#editor li[data-kind=\"14\"]')].map((li) => li.getAttribute('aria-checked'))")[:2], ['true', 'true'])
    # Toolbar controls: every one is named, toggles expose aria-pressed.
    bad = ed.js("""[...document.querySelectorAll('#format-toolbar button')].filter((b) =>
      !(b.getAttribute('aria-label') || b.textContent.trim())).length""")
    eq(bad, 0, 'every toolbar button has a name')
    for cmd in ['bold', 'italic', 'underline', 'align-left', 'list-bullet', 'link']:
        assert ed.page.locator(f'#format-toolbar [data-cmd="{cmd}"]').get_attribute('aria-pressed') in ('true', 'false'), cmd
    ed.caret('Treapwriter DOM view', 3)
    ed.js("tpw.view.setSelection(tpw.view.getSelection().anchor, tpw.view.getSelection().anchor + 4)")
    ed.press('Mod+b')
    eq(ed.page.locator('#format-toolbar [data-cmd="bold"]').get_attribute('aria-pressed'), 'true')


ADD_ITEMS = """(() => {
  window.log = [];
  const face = '<b>+</b>';
  window.offs = [
    tpw.formatBar.addItem({ id: 'stamp', group: 'extras', label: 'Stamp', title: 'Put a stamp', icon: face,
      run: (v) => v.command((ctx, f, t, sel) => { ctx.editor.applyEdit(f, f, '\\u{1F600}', ctx.author, ctx.now()); return { anchor: f + 2, head: f + 2 }; }),
      isActive: (v, st) => st.kind === 1, isEnabled: (v) => v.getSelection().head > 0 }),
    tpw.formatBar.addItem({ id: 'spacing', group: 'align', label: 'Spacing', menu: () => [1, 2, 3].map((n) => (
      { id: `s${n}`, label: `Spacing ${n}`, run: () => log.push(n), isActive: () => n === 2, isEnabled: () => n !== 3 })) }),
    tpw.formatBar.addItem({ id: 'dialog', group: 'extras', label: 'Dialog', run: () => document.getElementById('nav-probe').focus() }),
  ];
})()"""


@test
def added_items_work_like_built_in_ones(ed):
    ed.page.set_viewport_size({'width': 1600, 'height': 900})
    ed.open()
    ed.js("(() => { const i = document.createElement('input'); i.id = 'nav-probe'; document.body.prepend(i); })()")
    ed.caret('Treapwriter DOM view', None)
    ed.js(ADD_ITEMS)
    lay = layout(ed)
    eq([lay['rows'], lay['fits'], lay['docW'] <= lay['innerW']], [1, True, True])
    btn = ed.page.locator('#format-toolbar [data-cmd="stamp"]')
    eq([btn.get_attribute(a) for a in ('aria-label', 'title', 'aria-pressed')], ['Stamp', 'Put a stamp', 'true'])
    btn.click()
    eq(ed.leaf('Treapwriter')['text'], 'Treapwriter DOM view\U0001F600')
    assert ed.js('document.activeElement === tpw.view.root'), 'focus returns to the text'
    ed.caret('This page', 0)
    eq(btn.get_attribute('aria-pressed'), 'false')

    # A menu: checked and disabled choices, mouse and keyboard.
    sp = ed.page.locator('#format-toolbar [data-cmd="spacing"]')
    eq(sp.get_attribute('aria-haspopup'), 'true')
    sp.click()
    eq(ed.js("[...document.querySelectorAll('.tpw-tb-menu:not([hidden]) button')].map((b) => [b.textContent, b.getAttribute('aria-checked'), b.disabled])"),
       [['Spacing 1', 'false', False], ['Spacing 2', 'true', False], ['Spacing 3', 'false', True]])
    ed.page.click('.tpw-tb-menu [data-choice="s2"]')
    eq(ed.js('log'), [2])
    eq(sp.get_attribute('aria-expanded'), 'false')
    sp.focus()
    ed.press('Enter')
    eq(ed.js("document.activeElement.dataset.choice"), 's1', 'opened from the keyboard, the first choice has focus')
    ed.press('ArrowDown')
    ed.press('Enter')
    eq(ed.js('log'), [2, 2])
    assert ed.js('document.activeElement === tpw.view.root')

    # An item that opens a dialog keeps the focus it moved.
    ed.page.click('#format-toolbar [data-cmd="dialog"]')
    eq(ed.js('document.activeElement.id'), 'nav-probe')

    # The arrows walk over added items in order.
    ed.page.locator('#format-toolbar [data-cmd="case"]').focus()  # the demo's last
    ed.press('ArrowRight')
    eq(ed.js('document.activeElement.dataset.cmd'), 'image')
    ed.press('ArrowRight')
    eq(ed.js('document.activeElement.dataset.cmd'), 'stamp')
    ed.press('ArrowRight')
    eq(ed.js('document.activeElement.dataset.cmd'), 'dialog')

    ed.js('tpw.view.setReadOnly(true)')
    eq([btn.is_disabled(), sp.is_disabled()], [True, True])
    ed.js('tpw.view.setReadOnly(false)')

    # Narrow: the new group is in the menu, last.
    ed.page.set_viewport_size({'width': 768, 'height': 900})
    ed.page.wait_for_timeout(250)
    eq(ed.js("document.querySelector('.tpw-tb-more-menu').lastElementChild.dataset.group"), 'extras')
    eq(layout(ed)['rows'], 1)
    ed.page.click('.tpw-tb-more-btn')
    btn.click()
    assert ed.page.is_hidden('.tpw-tb-more-menu'), 'a choice closes the menu'

    ed.js('offs.forEach((off) => { off(); off(); })')
    eq(ed.js("document.querySelectorAll('[data-cmd=stamp], [data-cmd=spacing], [data-group=extras]').length"), 0)
    eq(ed.js("(() => { try { tpw.formatBar.addItem({ id: 'bold', label: 'x', run() {} }); } catch (e) { return e.message; } })()"),
       'The toolbar already has an item "bold"')




if __name__ == '__main__':
    run()
