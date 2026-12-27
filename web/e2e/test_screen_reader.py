"""What a screen reader is told. The document and its marks are read from
Chrome's accessibility tree, which Firefox does not give out, and what is spoken
from the editor's one live region."""
import json
import sys

from firefox import Unsupported
from harness import BASE, FIREFOX, eq, run, test

PIC = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
TABLE = '<p>top</p><table><tbody><tr><th>Name</th><th>Age</th></tr><tr><td>Ann</td><td>30</td></tr></tbody></table><p>after</p>'


def embed(ed, doc, options=''):
    ed.page.goto(f'{BASE}/e2e/embed.html')
    ed.page.wait_for_function('window.wordgard')
    ed.js(f"""(async () => {{
      window.wg = await wordgard.createEditor({{ parent: document.getElementById('host'), backend: '{ed.backend}',
        comments: {{ user: {{ id: 'a', name: 'Alice' }} }}, suggestions: true, doc: {json.dumps(doc)}, {options} }});
    }})()""")


def nodes(ed, root='wg.view.root'):
    """[role, name, properties, depth] of all that is told about `root`, in order."""
    if FIREFOX:
        raise Unsupported('Firefox does not give out its accessibility tree')
    cdp = ed.page.context.new_cdp_session(ed.page)
    all_ = cdp.send('Accessibility.getFullAXTree')['nodes']
    by_id = {n['nodeId']: n for n in all_}
    obj = cdp.send('Runtime.evaluate', {'expression': root})['result']['objectId']
    dom = cdp.send('DOM.describeNode', {'objectId': obj})['node']['backendNodeId']
    out = []

    def walk(n, depth):
        if not n.get('ignored'):
            role = n['role']['value']
            if role == 'InlineTextBox':
                return
            props = {p['name']: p['value'].get('value') for p in n.get('properties', [])}
            out.append([role, n.get('name', {}).get('value', ''), props, depth])
            depth += 1
        for c in n.get('childIds', []):
            if c in by_id:
                walk(by_id[c], depth)
    top = [n for n in all_ if n.get('backendDOMNodeId') == dom]
    assert top, f'{root} is not in the tree'
    walk(top[0], 0)
    cdp.detach()
    return out


def told(ed, *roles, root='wg.view.root'):
    return [[r, name] for r, name, _, _ in nodes(ed, root) if r in roles]


def read(ed, root='wg.view.root'):
    """The text that is read, without what the browser says for a list item."""
    return [name for role, name in told(ed, 'StaticText', root=root)]


def insert(ed, after, text):
    ed.js("""(a) => wg.view.command((ctx, from, to, sel) => {
      ctx.editor.applyEdit(a.at, a.at, a.text, 1, Date.now());
      return sel;
    })""", {'at': ed.caret(after, None), 'text': text})


def table_action(ed, name):
    ed.press('Shift+F10')
    ed.page.locator('.wg-table-menu [role^=menuitem]', has_text=name).first.click()


# --- the document ------------------------------------------------------------


@test
def a_header_row_has_column_headers(ed):
    embed(ed, TABLE)
    eq(told(ed, 'cell', 'columnheader', 'gridcell'),
       [['columnheader', 'Name'], ['columnheader', 'Age'], ['cell', 'Ann'], ['cell', '30']])
    ed.caret('Ann')
    table_action(ed, 'Header row')
    eq([r for r, _ in told(ed, 'cell', 'columnheader')], ['cell'] * 4, 'the header is off')


@test
def a_row_put_above_the_header_takes_its_place(ed):
    embed(ed, TABLE)
    ed.caret('Name')
    table_action(ed, 'Insert row above')
    roles = ed.js("[...wg.view.root.querySelectorAll('td')].map((td) => td.getAttribute('role'))")
    eq(roles, ['columnheader'] * 2 + [None] * 4)


@test
def a_picture_with_no_description_is_not_passed_over(ed):
    embed(ed, f'<p>before</p><p><img src="{PIC}" alt=""></p><p><img src="{PIC}" alt="A cat"></p><p>after</p>')
    eq(told(ed, 'image'), [['image', 'Image without a description'], ['image', 'A cat']])


@test
def a_picture_that_cannot_be_shown_is_still_a_picture(ed):
    embed(ed, '<p>before</p>')
    insert(ed, 'before', '\n![cat](javascript:1)\n![](javascript:1)')
    eq(told(ed, 'image', 'StaticText'),
       [['StaticText', 'before'], ['image', 'cat'], ['image', 'Image without a description']])


@test
def a_formula_is_read_once_and_whole(ed):
    embed(ed, '<p>before</p>')
    insert(ed, 'before', '\n$$\\frac{a+b}{2}$$')
    eq(told(ed, 'image', 'math', 'StaticText', 'generic')[1:], [['image', 'Formula: \\frac{a+b}{2}']])


@test
def the_language_of_code_is_not_read_as_code(ed):
    embed(ed, '<p>before</p><pre><code class="language-js">let a = 1;\nlet b = 2;</code></pre><p>after</p>')
    assert ed.js("Boolean(wg.view.root.querySelector('pre[data-lang=js]'))"), 'the code has a language'
    eq(''.join(read(ed)), 'beforelet a = 1;let b = 2;after')


@test
def a_nested_list_is_not_an_item_of_its_own(ed):
    embed(ed, '<ul><li>one<ul><li>deep a</li><li>deep b</li></ul></li><li>two</li></ul>')
    items = [[p.get('level'), d] for r, _, p, d in nodes(ed) if r == 'listitem']
    eq([lv for lv, _ in items], [1, 2, 2, 1], 'the levels')
    eq(len([1 for r, _, _, _ in nodes(ed) if r == 'list']), 2)


@test
def a_list_cut_by_the_window_does_not_claim_to_be_whole(ed):
    embed(ed, '<ul>' + ''.join(f'<li>item {i}</li>' for i in range(3000)) + '</ul><p>end</p><ul><li>x</li><li>y</li></ul>')
    size = """(() => [...new Set([...wg.view.root.querySelectorAll('li')].map((li) => `${li.textContent[0]} ${li.getAttribute('aria-setsize')}`))])()"""
    ed.page.wait_for_function("wg.view.root.querySelectorAll('.wg-spacer').length > 0")
    eq(ed.js(size), ['i -1'])
    ed.caret('item 0')
    ed.press('Mod+ArrowDown' if sys.platform == 'darwin' else 'Control+End')
    ed.page.wait_for_function("[...wg.view.root.querySelectorAll('li')].some((li) => li.textContent === 'y')")
    eq(sorted(ed.js(size)), ['i -1', 'x null', 'y null'], 'a whole list needs no size')


@test
def a_table_too_wide_for_the_page_stays_a_table(ed):
    cells = ''.join(f'<td>c{i}</td>' for i in range(24))
    embed(ed, f'<table><tbody><tr>{cells}</tr><tr>{cells}</tr></tbody></table><p>after</p>')
    assert ed.js("Boolean(wg.view.root.querySelector('.wg-table-wide'))"), 'it scrolls'
    eq([len(told(ed, r)) for r in ('table', 'row', 'cell')], [1, 2, 48])


@test
def the_mark_of_a_suggested_paragraph_is_not_text(ed):
    embed(ed, '<p>one two</p><p>three</p>')
    ed.js("wg.view.setMode('suggest')")
    ed.caret('one two', 4)
    ed.press('Enter')
    ed.caret('three', 0)
    ed.press('Backspace')
    marks = ed.js("wg.view.root.querySelectorAll('.wg-sug-split, .wg-sug-join').length")
    assert marks >= 2, f'{marks} marks'
    eq(''.join(read(ed)).replace(' ', ''), 'onetwothree')


@test
def nothing_told_to_a_screen_reader_is_copied_or_saved(ed):
    embed(ed, TABLE + f'<ul><li>one<ul><li>deep</li></ul></li></ul><p><img src="{PIC}" alt=""></p>')
    ed.js("""(() => {
      window.copied = null;
      document.addEventListener('copy', (e) => { window.copied = e.clipboardData.getData('text/html'); });
    })()""")
    ed.js('wg.view.focus()')
    ed.press('Mod+a')
    ed.press('Mod+c')
    ed.page.wait_for_function('window.copied !== null')
    for name, html in (('copied', ed.js('window.copied')), ('getHTML', ed.js('wg.getHTML()'))):
        assert 'Ann' in html, f'{name}: {html[:200]}'
        for word in ('role=', 'aria-', 'without a description'):
            assert word not in html, f'{word} is in the {name} HTML: {html}'


run()
