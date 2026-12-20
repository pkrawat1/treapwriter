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
      for (const g of host.querySelectorAll(':scope > .wg-tb-group')) {
        groups++;
        const r = g.getBoundingClientRect();
        tops.add(Math.round(r.top));
      }
      const more = host.querySelector('.wg-tb-more');
      const hr = host.getBoundingClientRect();
      const last = [...host.querySelectorAll(':scope > .wg-tb-group, :scope > .wg-tb-more:not([hidden])')].pop().getBoundingClientRect();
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
        ed.page.wait_for_function("document.querySelector('.wg-tb-group')")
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


@test(backends=['wasm'])
def overflow_menu_works_and_keyboard(ed):
    ed.page.set_viewport_size({'width': 768, 'height': 900})
    ed.open()
    ed.page.wait_for_timeout(200)
    assert layout(ed)['moreShown'], 'more button appears when narrow'
    btn = ed.page.locator('#format-toolbar .wg-tb-more-btn')
    eq(btn.get_attribute('aria-expanded'), 'false')
    eq(btn.get_attribute('aria-haspopup'), 'true')
    # Controls in the closed menu are not reachable or visible.
    assert not ed.page.locator('#format-toolbar [data-cmd="list-bullet"]').is_visible()
    btn.click()
    eq(btn.get_attribute('aria-expanded'), 'true')
    # The last groups moved, so the bullet button is in the menu now.
    bullet = ed.page.locator('#format-toolbar .wg-tb-more-menu [data-cmd="list-bullet"]')
    assert bullet.is_visible()
    ed.caret('Wordgard DOM view', None)
    bullet.click()
    eq(ed.leaf('Wordgard DOM view')['kind'], 9, 'menu control formats the document')
    eq(btn.get_attribute('aria-expanded'), 'false', 'menu closes after a choice')
    assert ed.js('document.activeElement === document.getElementById("editor")'), 'focus returns to the text'

    # Alt+F10 reaches the toolbar, arrows walk it, Escape closes the menu then leaves.
    ed.js('wg.view.focus()')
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
    eq(ed.js('document.activeElement.classList.contains("wg-tb-more-btn")'), True, 'Escape closes the menu and stays on the button')
    ed.press('Escape')
    assert ed.js('document.activeElement === document.getElementById("editor")')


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
    ed.page.wait_for_function('window.wg && window.wg.ready', timeout=15000)
    assert ed.page.url.split('?')[0].endswith('/dom.html'), ed.page.url
    eq(ed.js('wg.backend'), 'mock', 'query string survives the redirect')
    links = ed.js("[...document.querySelectorAll('nav.wg-nav a')].map((a) => [a.getAttribute('href'), a.getAttribute('aria-current')])")
    eq([l[0] for l in links], ['dom.html', 'dom-collab.html', 'canvas.html', 'collab.html'])
    eq(links[0][1], 'page')
    ed.page.goto(f'{BASE}/canvas.html?backend=mock')
    ed.page.wait_for_selector('#editor')
    eq(ed.js("document.querySelector('nav.wg-nav a[aria-current]').getAttribute('href')"), 'canvas.html')
    ed.page.goto(f'{BASE}/')
    ed.page.wait_for_function('window.wg && window.wg.ready', timeout=15000)


@test(backends=['wasm'])
def collab_columns_have_toolbars(ed):
    ed.page.goto(f'{BASE}/dom-collab.html')
    ed.page.wait_for_function('window.wgc && window.wgc.ready', timeout=15000)
    eq(ed.js("document.querySelectorAll('.collab-client .wg-fmt-toolbar').length"), 2, 'one toolbar per column')
    for w in WIDTHS:
        ed.page.set_viewport_size({'width': w, 'height': 900})
        ed.page.wait_for_timeout(200)
        rows = ed.js("""[...document.querySelectorAll('.collab-client .wg-fmt-toolbar')].map((h) => {
          const tops = new Set([...h.querySelectorAll(':scope > .wg-tb-group')].map((g) => Math.round(g.getBoundingClientRect().top)));
          return [tops.size, h.getBoundingClientRect().height];
        })""")
        for n, h in rows:
            assert n <= 1 and h < 45, f'{w}px: each column toolbar is one row {rows}'
    # Bold in Bob's column formats Bob's text only, then reaches Alice.
    ed.page.set_viewport_size({'width': 1600, 'height': 900})
    ed.page.wait_for_timeout(200)
    ed.js("""(() => { const v = wgc.clients.get('bob').view; const r = v.leaves.find((r) => r.text.startsWith('Collaborating'));
      v.focus(); v.setSelection(r.start, r.start + 5); })()""")
    ed.page.locator('.collab-client[data-client="bob"] [data-cmd="bold"]').click()
    eq(ed.page.locator('.collab-client[data-client="bob"] [data-cmd="bold"]').get_attribute('aria-pressed'), 'true')
    eq(ed.page.locator('.collab-client[data-client="alice"] [data-cmd="bold"]').get_attribute('aria-pressed'), 'false')
    ed.page.wait_for_function('wgc.converged()', timeout=10000)
    eq(ed.js("wgc.clients.get('alice').view.root.querySelector('b, strong') !== null"), True, 'the mark synced to Alice')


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
    ed.caret('Wordgard DOM view', 3)
    ed.js("wg.view.setSelection(wg.view.getSelection().anchor, wg.view.getSelection().anchor + 4)")
    ed.press('Mod+b')
    eq(ed.page.locator('#format-toolbar [data-cmd="bold"]').get_attribute('aria-pressed'), 'true')



if __name__ == '__main__':
    run()
