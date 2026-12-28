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
    ed.page.wait_for_function('window.treapwriter')
    ed.js(f"""(async () => {{
      window.tpw = await treapwriter.createEditor({{ parent: document.getElementById('host'), backend: '{ed.backend}',
        comments: {{ user: {{ id: 'a', name: 'Alice' }} }}, suggestions: true, doc: {json.dumps(doc)}, {options} }});
    }})()""")


def nodes(ed, root='tpw.view.root'):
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


def told(ed, *roles, root='tpw.view.root'):
    return [[r, name] for r, name, _, _ in nodes(ed, root) if r in roles]


def read(ed, root='tpw.view.root'):
    """The text that is read, without what the browser says for a list item."""
    return [name for role, name in told(ed, 'StaticText', root=root)]


def insert(ed, after, text):
    ed.js("""(a) => tpw.view.command((ctx, from, to, sel) => {
      ctx.editor.applyEdit(a.at, a.at, a.text, 1, Date.now());
      return sel;
    })""", {'at': ed.caret(after, None), 'text': text})


def table_action(ed, name):
    ed.press('Shift+F10')
    ed.page.locator('.tpw-table-menu [role^=menuitem]', has_text=name).first.click()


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
    roles = ed.js("[...tpw.view.root.querySelectorAll('td')].map((td) => td.getAttribute('role'))")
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
    assert ed.js("Boolean(tpw.view.root.querySelector('pre[data-lang=js]'))"), 'the code has a language'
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
    size = """(() => [...new Set([...tpw.view.root.querySelectorAll('li')].map((li) => `${li.textContent[0]} ${li.getAttribute('aria-setsize')}`))])()"""
    ed.page.wait_for_function("tpw.view.root.querySelectorAll('.tpw-spacer').length > 0")
    eq(ed.js(size), ['i -1'])
    ed.caret('item 0')
    ed.press('Mod+ArrowDown' if sys.platform == 'darwin' else 'Control+End')
    ed.page.wait_for_function("[...tpw.view.root.querySelectorAll('li')].some((li) => li.textContent === 'y')")
    eq(sorted(ed.js(size)), ['i -1', 'x null', 'y null'], 'a whole list needs no size')


@test
def a_table_too_wide_for_the_page_stays_a_table(ed):
    cells = ''.join(f'<td>c{i}</td>' for i in range(24))
    embed(ed, f'<table><tbody><tr>{cells}</tr><tr>{cells}</tr></tbody></table><p>after</p>')
    assert ed.js("Boolean(tpw.view.root.querySelector('.tpw-table-wide'))"), 'it scrolls'
    eq([len(told(ed, r)) for r in ('table', 'row', 'cell')], [1, 2, 48])


@test
def the_mark_of_a_suggested_paragraph_is_not_text(ed):
    embed(ed, '<p>one two</p><p>three</p>')
    ed.js("tpw.view.setMode('suggest')")
    ed.caret('one two', 4)
    ed.press('Enter')
    ed.caret('three', 0)
    ed.press('Backspace')
    marks = ed.js("tpw.view.root.querySelectorAll('.tpw-sug-split, .tpw-sug-join').length")
    assert marks >= 2, f'{marks} marks'
    eq(''.join(read(ed)).replace(' ', ''), 'onetwothree')


@test
def nothing_told_to_a_screen_reader_is_copied_or_saved(ed):
    embed(ed, TABLE + f'<ul><li>one<ul><li>deep</li></ul></li></ul><p><img src="{PIC}" alt=""></p>')
    ed.js("""(() => {
      window.copied = null;
      document.addEventListener('copy', (e) => { window.copied = e.clipboardData.getData('text/html'); });
    })()""")
    ed.js('tpw.view.focus()')
    ed.press('Mod+a')
    ed.press('Mod+c')
    ed.page.wait_for_function('window.copied !== null')
    for name, html in (('copied', ed.js('window.copied')), ('getHTML', ed.js('tpw.getHTML()'))):
        assert 'Ann' in html, f'{name}: {html[:200]}'
        for word in ('role=', 'aria-', 'without a description'):
            assert word not in html, f'{word} is in the {name} HTML: {html}'


# --- what is spoken ----------------------------------------------------------


# Everything the live regions of the page or of the shadow root `tree` came to
# hold since, as [text, whether the region was there before it spoke]. A region
# that is shown or put in with its text already there is often not read.
LISTEN = """(where) => {
  const tree = where ?? document;
  const region = '[role=status], [role=alert], [aria-live]';
  const heard = new Set([...tree.querySelectorAll(region)].filter((el) => el.checkVisibility()));
  window.said = [];
  new MutationObserver((records) => {
    for (const r of records) {
      const el = r.target.closest?.(region) ?? r.target.parentElement?.closest(region);
      const text = el && [...r.addedNodes].map((n) => n.textContent).join('').trim();
      if (text) said.push([text, heard.has(el)]);
    }
  }).observe(tree, { subtree: true, childList: true, characterData: true });
}"""


def listen(ed, where='null'):
    ed.js(f'({LISTEN})({where})')


def said(ed, wait=700):
    """What has been spoken since the last call."""
    ed.page.wait_for_timeout(wait)
    return [text for text, there in ed.js('window.said.splice(0)') if there]


@test
def there_is_one_region_beside_the_text_for_each_editor(ed):
    embed(ed, '<p>one</p>')
    ed.js("""(async () => { window.tpw2 = await treapwriter.createEditor({ parent: document.getElementById('second'), backend: tpw.editor.constructor === undefined ? undefined : %s, doc: '<p>two</p>' }); })()""" % json.dumps(ed.backend))
    where = """[tpw, tpw2].map((w) => [...w.ui.box.querySelectorAll('[role=status]')].map((el) => !w.view.root.contains(el) && el.checkVisibility()))"""
    eq(ed.js(where), [[True], [True]])
    listen(ed)
    ed.js('tpw2.setReadOnly(true)')
    eq(said(ed), ['The document is now read-only'])
    eq(ed.js("tpw.ui.box.querySelector('[role=status]').textContent"), '')
    ed.js('tpw2.destroy()')
    eq(ed.js("document.querySelectorAll('#second *').length"), 0)


@test
def the_region_is_in_the_shadow_root_of_the_editor(ed):
    from test_shadow import shadow
    shadow(ed, 'open')
    listen(ed, 'tree')
    ed.js('tpw.setReadOnly(true)')
    eq(said(ed), ['The document is now read-only'])


@test
def typing_and_the_edits_of_a_peer_are_not_spoken(ed):
    embed(ed, '<p>Hello world</p><p>second</p>')
    ed.caret('Hello', None)
    listen(ed)
    ed.type(' and more')
    ed.press('Enter')
    ed.type('a line')
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(1, 1, 'X', 2, Date.now()))")
    eq(said(ed), [])


@test
def undo_is_spoken_with_the_line_it_was_in(ed):
    embed(ed, ''.join(f'<p>line {i}</p>' for i in range(80)))
    ed.caret('line 2', None)
    ed.type('!')
    listen(ed)
    ed.press('Mod+z')
    eq(said(ed), ['Undone'])
    ed.press('Mod+Shift+z')
    eq(said(ed), ['Redone'])
    ed.caret('line 77', None)
    ed.press('Mod+z')
    eq(said(ed), ['Undone: line 2'])


@test
def cells_selected_by_keyboard_are_spoken_once(ed):
    embed(ed, TABLE)
    ed.caret('Name', None)
    listen(ed)
    ed.press('Shift+ArrowRight')
    eq(said(ed), ['Age. 2 cells selected'])
    ed.press('Shift+ArrowLeft')
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowDown')
    eq(said(ed), ['30. 4 cells selected'], 'only where a run of keys ended')


@test
def table_actions_are_spoken(ed):
    embed(ed, TABLE)
    ed.caret('Ann')
    listen(ed)
    table_action(ed, 'Insert row below')
    eq(said(ed), ['Insert row below, done'])
    table_action(ed, 'Header row')
    eq(said(ed), ['Header row off'])
    ed.js("tpw.view.setMode('suggest')")
    said(ed)
    table_action(ed, 'Delete column')
    eq(said(ed), ['Suggested: Delete column'])


@test
def a_ticked_task_is_spoken(ed):
    embed(ed, '<p>x</p>')
    ed.caret('x', 0)
    ed.press('Mod+Shift+9')
    if not ed.js("Boolean(tpw.view.root.querySelector('[role=checkbox]'))"):
        raise AssertionError('no checklist')
    listen(ed)
    ed.press('Mod+Enter')
    eq(said(ed), ['Ticked'])
    ed.press('Mod+Enter')
    eq(said(ed), ['Not ticked'])


@test
def comments_are_spoken(ed):
    embed(ed, '<p>Hello brave world</p><p>second line</p>')
    r = ed.leaf('Hello')
    listen(ed)
    ed.js('(a) => tpw.ui.comments.addComment("why?", a.from, a.to)', {'from': r['start'] + 6, 'to': r['start'] + 11})
    eq(said(ed), ['Comment added'])
    ed.caret('second')
    eq(said(ed), [])
    ed.caret('Hello', 5)
    ed.press('ArrowRight')
    ed.press('ArrowRight')
    ed.press('ArrowRight')
    eq(said(ed), ['Comment by Alice'], 'once, on the way in')
    ed.type('x')
    eq(said(ed), [], 'not while typing in it')
    ed.press('Alt+F12')
    ed.type('because')
    ed.press('Mod+Enter')
    eq(said(ed), ['Reply added'])
    ed.js('tpw.ui.comments.resolve(tpw.ui.comments.active)')
    eq(said(ed), ['Comment resolved'])
    ed.js('(() => { const c = tpw.ui.comments; const [t] = c.store.threads.values(); c.resolve(t.id, false); c.remove(t.id); })()')
    eq(said(ed), ['Comment reopened', 'Comment deleted'])


@test
def suggestions_are_spoken(ed):
    embed(ed, '<p>Hello brave world</p><p>second line</p>')
    listen(ed)
    ed.js('tpw.view.focus()')
    ed.press('Mod+Shift+Alt+x')
    eq(said(ed), ['Suggesting'])
    r = ed.leaf('Hello')
    ed.select(r['start'] + 6, r['start'] + 11)
    ed.press('Backspace')
    ed.caret('second', None)
    ed.type('!!')
    eq(said(ed), [], 'not of what is typed')
    ed.caret('Hello', 5)
    said(ed)
    ed.press('ArrowRight')
    ed.press('ArrowRight')
    eq(said(ed), ['Suggestion by You: Delete \u201cbrave\u201d'])
    ed.press('Alt+F12')
    ed.press('Enter')
    eq(said(ed), ['Suggestion accepted'])
    ed.js('tpw.ui.suggestions.rejectAll()')
    eq(said(ed), ['All suggestions rejected'])


@test
def find_speaks_of_what_the_user_asked_for(ed):
    embed(ed, '<p>one two one</p><p>one more</p>')
    ed.caret('one two')
    listen(ed)
    ed.press('Mod+f')
    ed.type('one')
    eq(said(ed, 900), ['1 of 3'], 'the count once, not for each letter')
    ed.press('Enter')
    eq(said(ed, 900), ['2 of 3'])
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(tpw.view.leaves[1].start, tpw.view.leaves[1].start, 'one ', 2, Date.now()))")
    ed.page.wait_for_function("tpw.ui.find.countEl.textContent.endsWith('of 4')")
    eq(said(ed, 900), [], 'not the edit of a peer')
    ed.press('Alt+r') if sys.platform != 'darwin' else ed.js("tpw.ui.find.setOption('regex', true)")
    ed.type('(')
    eq(said(ed, 900), ['Invalid pattern'])
    eq(ed.js("tpw.ui.find.input.getAttribute('aria-invalid')"), 'true')
    ed.press('Backspace')
    eq(ed.js("tpw.ui.find.input.getAttribute('aria-invalid')"), None)


@test
def a_lost_connection_and_a_lock_are_spoken(ed):
    embed(ed, '<p>Hello</p>')
    listen(ed)
    ed.js('tpw.view.setConnected(false)')
    ed.js('tpw.view.setConnected(true)')
    eq(said(ed), [], 'the first connection')
    ed.js('tpw.view.setConnected(false)')
    eq(said(ed), ['Connection lost'])
    ed.js('tpw.view.setConnected(false)')
    ed.js('tpw.view.setConnected(true)')
    eq(said(ed), ['Connection restored'])
    ed.js('tpw.setReadOnly(true)')
    eq(said(ed), ['The document is now read-only'])
    ed.js('tpw.setReadOnly(false)')
    eq(said(ed), ['Editing'])


@test(backends=['wasm'])
def a_notice_is_spoken(ed):
    embed(ed, TABLE)
    ed.js("tpw.view.setMode('suggest')")
    r = ed.leaf('Ann')
    ed.js('(p) => tpw.view.cells.select(p[0], p[1])', [r['start'], ed.leaf('30')['start']])
    ed.page.wait_for_timeout(300)
    listen(ed)
    table_action(ed, 'Merge cells')
    eq(said(ed), ['Cells merged. This cannot be a suggestion, so it applies right away.'])


if __name__ == '__main__':
    run()
