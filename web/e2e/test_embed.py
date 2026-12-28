"""The entry point: a page that imports web/src/index.js and nothing else."""
import json
import re

from firefox import Unsupported
from harness import BASE, FIREFOX, eq, run, test

def open_page(ed):
    ed.page.goto(f'{BASE}/e2e/embed.html')
    ed.page.wait_for_function('window.treapwriter')
    ed.js(f"window.common = {{ backend: '{ed.backend}' }}")
    # The first mount loads the core and adds the shared styles.
    ed.js("treapwriter.createEditor({ parent: document.getElementById('host'), ...common }).then((e) => e.destroy())")


def mount(ed, options='', name='tpw', parent='host'):
    ed.js(f"""(async () => {{
      window.{name} = await treapwriter.createEditor({{ parent: document.getElementById('{parent}'), ...common, {options} }});
    }})()""")


def text(ed, name='tpw'):
    return ed.js(f'{name}.view.root.innerText').strip()


def listeners(ed, session, expr):
    obj = session.send('Runtime.evaluate', {'expression': expr})['result']['objectId']
    return len(session.send('DOMDebugger.getEventListeners', {'objectId': obj})['listeners'])


def snapshot(ed):
    """A document in the snapshot form, made by the editor itself."""
    mount(ed, "doc: '<h1>Title</h1><p>Hello <b>world 😀</b></p>'")
    ed.js('void (window.saved = tpw.getJSON(), tpw.destroy())')


@test
def suggested_changes_can_be_embedded_and_html_keeps_them_marked(ed):
    open_page(ed)
    mount(ed, "doc: '<p>Hello world</p>', mode: 'suggest', suggestions: true")
    eq(ed.js("tpw.ui.box.querySelectorAll('.tpw-mode-select').length"), 1)
    ed.js('tpw.focus()')
    ed.js("tpw.view.setSelection(tpw.view.leaves[0].start + 5, tpw.view.leaves[0].start + 11)")
    ed.press('Backspace')
    ed.type('!')
    html = ed.js('tpw.getHTML()')
    assert '<del' in html and '<ins' in html, html
    ed.js('tpw.setHTML(tpw.getHTML())')
    ed.js('tpw.ui.suggestions.rejectAll()')
    eq(text(ed), 'Hello world')
    ed.js('tpw.setReadOnly(true); tpw.destroy()')
    eq(ed.js("document.querySelectorAll('.tpw-suggestions, .tpw-mode-select').length"), 0)


@test
def suggestions_name_nobody_the_host_has_not_named(ed):
    open_page(ed)
    names = "[...document.querySelectorAll('.tpw-sug-author')].map((n) => n.textContent)"
    for authors, want in [('true', ['You', 'Another author']), ("{ authors: { name: (id) => 'Person ' + id, color: () => 'red' } }", ['Person 42', 'Person 7'])]:
        ed.js('window.me = 42')
        mount(ed, f"author: () => me, doc: '<p>one</p><p>two</p>', mode: 'suggest', suggestions: {authors}")
        ed.page.click('#host .tpw-dom p >> nth=0')
        ed.press('End')
        ed.type(' mine')
        ed.js('window.me = 7')
        ed.press('ArrowDown')
        ed.press('End')
        ed.type(' other')
        ed.js('window.me = 42; tpw.ui.suggestions.refresh()')
        eq(ed.js(names), want)
        ed.js('tpw.destroy()')


@test
def suggestions_have_the_colours_the_host_gives_its_authors(ed):
    open_page(ed)
    ed.js("window.me = 42; window.colours = { 42: 'rgb(200, 0, 0)', 7: 'rgb(0, 0, 200)' }")
    mount(ed, "author: () => me, doc: '<p>one</p><p>two</p><p>three</p>', mode: 'suggest',"
              " suggestions: { authors: { name: (id) => 'Person ' + id, color: (id) => colours[id] } }")
    for me in (42, 7):
        ed.js(f'window.me = {me}')
        ed.page.click(f'#host .tpw-dom p >> nth={0 if me == 42 else 1}')
        ed.press('End')
        ed.type(' new')
        ed.press('Enter')
    ed.js('tpw.ui.suggestions.refresh()')
    # A bar, a caret or an underline: all of them are drawn with this colour.
    colours = '''[...document.querySelectorAll('%s')].map((n) => {
        const probe = n.appendChild(document.createElement('i'));
        probe.style.color = 'var(--tpw-sug-color)';
        const { color } = getComputedStyle(probe);
        probe.remove();
        return color;
    })'''
    both = ['rgb(200, 0, 0)', 'rgb(0, 0, 200)']
    eq(ed.js(colours % '#host .tpw-dom ins'), both)
    eq(sorted(set(ed.js(colours % '#host .tpw-dom .tpw-sug-block'))), sorted(both))
    eq(sorted(set(ed.js(colours % '.tpw-sug-card'))), sorted(both))
    # What the host says later goes for what is already on the page.
    ed.js("colours[7] = 'rgb(0, 200, 0)'; tpw.ui.suggestions.refresh()")
    both[1] = 'rgb(0, 200, 0)'
    eq(ed.js(colours % '#host .tpw-dom ins'), both)
    eq(sorted(set(ed.js(colours % '.tpw-sug-card'))), sorted(both))
    ed.js('tpw.destroy()')


@test
def a_snapshot_opens_takes_typing_and_leaves_no_trace(ed):
    open_page(ed)
    snapshot(ed)
    s = ed.page.context.new_cdp_session(ed.page)
    targets = ('document', 'window', 'document.body', "document.getElementById('host')")
    before = [listeners(ed, s, x) for x in targets]
    children = ed.js('document.body.childElementCount')
    mount(ed, 'doc: saved, comments: true, suggestions: true, wordCount: true')
    eq(ed.js('tpw.view.leaves.map((r) => r.text)'), ['Title', 'Hello world 😀'])
    eq(ed.js('tpw.editor.canUndo()'), False)
    ed.js('tpw.focus()')
    ed.press('Mod+z')
    eq(ed.js('JSON.stringify(tpw.getJSON()) === JSON.stringify(saved)'), True, 'undo right after opening does nothing')
    ed.press('Mod+ArrowDown' if ed.js("navigator.platform.startsWith('Mac')") else 'Control+End')
    ed.type('!')
    assert 'world 😀!' in ed.js('JSON.stringify(tpw.getJSON())')
    ed.press('Mod+z')
    eq(ed.js('JSON.stringify(tpw.getJSON()) === JSON.stringify(saved)'), True)
    ed.js('tpw.destroy()')
    eq([listeners(ed, s, x) for x in targets], before)
    eq(ed.js("[document.getElementById('host').childNodes.length, document.body.childElementCount]"), [0, children])
    ed.js('tpw.destroy()')


@test
def the_outline_and_the_characters_work_without_a_toolbar(ed):
    open_page(ed)
    mount(ed, "doc: '<h1>One</h1><p>a</p><h2>Two</h2>', toolbar: false, readOnly: true")
    ed.js("tpw.ui.outline.open({ focus: true })")
    eq(ed.js("[...document.querySelectorAll('.tpw-outline [role=treeitem]')].map((e) => e.textContent)"), ['One', 'Two'])
    ed.press('End')
    ed.press('Enter')
    eq(ed.js("tpw.view.index.leafAt(tpw.view.getSelection().head).text"), 'Two')
    ed.js("tpw.setHTML('<h1>Other</h1>')")
    ed.page.wait_for_function("document.querySelector('.tpw-outline').textContent.includes('Other')")
    ed.js("(tpw.setReadOnly(false), tpw.focus(), tpw.ui.symbols.open())")
    ed.type('euro')
    ed.press('Enter')
    assert '\u20ac' in text(ed), text(ed)
    ed.js("(tpw.ui.symbols.open(), tpw.destroy())")
    eq(ed.js("document.querySelectorAll('.tpw-outline, .tpw-symbols').length"), 0)
    mount(ed, 'outline: false')
    eq(ed.js("[tpw.ui.outline, tpw.ui.toolbar.buttons.break.title]"), [None, 'Insert'])
    ed.js('tpw.destroy()')


@test
def doc_is_a_snapshot_html_or_plain_text(ed):
    open_page(ed)
    for doc, want in [
        ("'<h2>One</h2><ul><li>two</li></ul>'", [[2, 'One'], [9, ''], [0, 'two']]),
        ("'a < b and <b> is a tag\\r\\nsecond 😀'", [[0, 'a < b and <b> is a tag'], [0, 'second 😀']]),
        ("''", [[0, '']]),
        ("{ text: '<p>shown as typed</p>' }", [[0, '<p>shown as typed</p>']]),
        ("{ html: 'bare words' }", [[0, 'bare words']]),
    ]:
        mount(ed, f'doc: {doc}')
        got = ed.js('tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => [b.kind, b.text])')
        if want[0][0] == 2:
            eq([t for _, t in got if t], ['One', 'two'], doc)
            eq(got[0][0], 2)
        else:
            eq(got, want, doc)
        eq(ed.js('tpw.editor.canUndo()'), False)
        ed.js('tpw.destroy()')
    err = ed.js("treapwriter.createEditor({ parent: document.getElementById('host'), ...common, doc: 7 }).catch((e) => e.message)")
    assert 'doc' in err, err
    eq(ed.js("document.getElementById('host').childNodes.length"), 0)


@test
def an_author_that_would_be_stored_as_another_is_refused(ed):
    open_page(ed)
    made = """(author) => treapwriter.createEditor({ parent: document.getElementById('host'), ...common, doc: 'text', author: eval(author) })
      .then((e) => { e.destroy(); return 'made'; }, (e) => e.message)"""
    for author in ('70000', '-1', '1.5', 'NaN', '"7"', '() => 70000', 'null'):
        said = ed.js(made, author)
        assert '65535' in said, (author, said)
    eq(ed.js("document.getElementById('host').childNodes.length"), 0)
    for author in ('1', '65535', '() => 65535'):
        eq(ed.js(made, author), 'made')


@test
def without_a_doc_the_editor_starts_with_an_empty_line(ed):
    open_page(ed)
    for change in [
        "treapwriter.importIR(tpw.view, treapwriter.htmlToIR('<h1>T</h1><p>b</p>'), { replace: true })",
        """(() => {
          tpw.focus();
          const clipboardData = new DataTransfer();
          clipboardData.setData('text/html', '<h1>T</h1><p>b</p>');
          tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        })()""",
    ]:
        mount(ed)
        eq(ed.js('[tpw.editor.blockCount(), tpw.view.leaves.length, tpw.editor.canUndo()]'), [1, 1, False])
        ed.js(change)
        eq(ed.js('tpw.view.leaves.map((r) => r.text)'), ['T', 'b'])
        ed.js('tpw.destroy()')
    mount(ed)
    ed.js('tpw.view.insertTable(2, 2)')
    eq(ed.js("tpw.view.root.querySelectorAll('td').length"), 4)


@test
def html_comes_back_as_it_went_in(ed):
    open_page(ed)
    mount(ed, """doc: '<h1 style="text-align:center">T</h1><p><span style="font-family:Arial;font-size:18pt">big</span> <span data-x-mention="u1">@Ann</span></p>'
      + '<table><tbody><tr><td><ul><li>in cell</li></ul></td><td>b</td></tr></tbody></table><p>end</p>'""")
    same_after_a_round_trip(ed)
    eq(ed.js("tpw.view.root.querySelector('[data-x-mention=\"u1\"]').textContent"), '@Ann')


# The mock has no way to say in a snapshot which cells a merged one covers.
@test(backends=['wasm'])
def html_keeps_merged_cells_and_lists_in_them(ed):
    open_page(ed)
    mount(ed, """doc: '<table><tbody><tr><td colspan="2"><ul><li>in cell</li></ul></td></tr><tr><td>a</td><td>b</td></tr></tbody></table><p>end</p>'""")
    eq(ed.js("[...tpw.view.root.querySelectorAll('td')].map((c) => c.colSpan)"), [2, 1, 1])
    eq(ed.js("tpw.view.root.querySelectorAll('td li').length"), 1)
    same_after_a_round_trip(ed)


def same_after_a_round_trip(ed):
    eq(ed.js("""(() => {
      const before = JSON.stringify(tpw.getJSON());
      tpw.setHTML(tpw.getHTML());
      const after = JSON.stringify(tpw.getJSON());
      return after === before || [before, after];
    })()"""), True)


@test
def opening_another_document_forgets_the_last_one(ed):
    open_page(ed)
    mount(ed, "doc: 'first document'")
    ed.js('void (window.events = [], tpw.on("transaction", (e) => events.push([e.kind, e.remote, e.changes])), tpw.focus())')
    ed.type('typed ')
    ed.js("tpw.setHTML('<p>second</p>')")
    eq(text(ed), 'second')
    eq(ed.js('tpw.editor.canUndo()'), False)
    ed.press('Mod+z')
    eq(text(ed), 'second')
    eq(ed.js('events[events.length - 1]'), ['load', False, None])
    # The caret starts the new document, and undo gives back the selection the
    # new document had.
    ed.type('X')
    eq(text(ed), 'Xsecond')
    ed.press('Mod+z')
    eq([text(ed), ed.js('tpw.view.getSelection().head === tpw.view.leaves[0].start')], ['second', True])
    # setJSON loads what a host kept, and a bad one changes nothing.
    ed.js("void (window.kept = tpw.getJSON(), tpw.setHTML('<p>third</p>'), tpw.setJSON(kept))")
    eq(text(ed), 'second')
    assert ed.js("(() => { try { tpw.setJSON({ nonsense: true }); return 'loaded'; } catch (e) { return 'threw'; } })()") == 'threw'
    eq(text(ed), 'second')


@test
def loading_leaves_focus_and_scroll_of_the_host_alone(ed):
    open_page(ed)
    mount(ed, "doc: 'one'")
    ed.js("void (document.querySelector('h1').tabIndex = 0, document.querySelector('h1').focus(), tpw.setHTML('<p>two</p>'))")
    eq(ed.js('document.activeElement.tagName'), 'H1')


@test
def events_can_be_heard_and_stopped(ed):
    open_page(ed)
    mount(ed, """doc: 'abc', onChange: (e) => log.push('option ' + e.kind)""".replace('log', '(window.log ??= [])'))
    ed.js("""void (window.log = [], window.hear = (e) => log.push('on ' + e.kind),
      tpw.on('change', hear), tpw.on('change', hear), window.stop = tpw.on('selectionChange', () => log.push('sel')), tpw.focus())""")
    ed.js('void (stop(), log.length = 0)')
    ed.type('x')
    eq(ed.js('log'), ['option edit', 'on edit'])
    ed.js("void (log.length = 0, tpw.off('change', hear))")
    ed.type('y')
    eq(ed.js('log'), ['option edit'])
    assert ed.js("(() => { try { tpw.on('nope', () => {}); } catch (e) { return e.message; } })()")


@test
def read_only_can_be_switched(ed):
    open_page(ed)
    mount(ed, "doc: 'fixed', readOnly: true")
    ed.js('tpw.focus()')
    ed.type('x')
    eq(text(ed), 'fixed')
    eq(ed.js("tpw.ui.toolbar.buttons.bold.disabled"), True)
    # The host may still open another document.
    ed.js("tpw.setHTML('<p>other</p>')")
    eq(text(ed), 'other')
    ed.js('void (tpw.setReadOnly(false), tpw.focus())')
    ed.type('x')
    eq(text(ed), 'xother')


@test
def the_toolbar_works_and_can_be_left_out_or_placed(ed):
    open_page(ed)
    mount(ed, "doc: 'words'")
    ed.js('void (tpw.focus(), tpw.view.setSelection(tpw.view.leaves[0].start, tpw.view.leaves[0].start + 5))')
    ed.page.click('#host [data-cmd="bold"]')
    eq(ed.js("tpw.getHTML().includes('<strong>words') || tpw.getHTML()"), True)
    ed.page.click('#host .tpw-toolbar button >> text=Undo')
    eq(ed.js('tpw.editor.canUndo()'), False)
    ed.js("tpw.ui.toolbar.buttons.table.click()")
    eq(ed.js("tpw.view.root.querySelectorAll('td').length"), 9)
    ed.js('tpw.destroy()')
    mount(ed, "doc: 'words', toolbar: false, find: false")
    eq(ed.js("document.querySelectorAll('#host .tpw-toolbar, #host .tpw-find').length"), 0)
    ed.js('tpw.destroy()')
    mount(ed, "doc: 'words', toolbar: document.getElementById('second')")
    eq(ed.js("[document.querySelectorAll('#host .tpw-fmt-row').length, document.querySelectorAll('#second .tpw-fmt-row').length]"), [0, 1])
    ed.js('tpw.destroy()')
    eq(ed.js("document.getElementById('second').childNodes.length"), 0)


@test
def without_a_toolbar_the_commands_are_there(ed):
    open_page(ed)
    mount(ed, "doc: '<p><b>one</b> two</p><p>three</p>', toolbar: false")
    ed.js('void (tpw.focus(), tpw.view.setSelection(tpw.view.leaves[0].start + 1))')
    ed.press('Mod+Alt+c')
    ed.press('Shift+F3')
    ed.js('void tpw.view.setSelection(tpw.view.leaves[1].start, tpw.view.leaves[1].start + 2)')
    ed.press('Mod+Alt+v')
    eq(ed.js("tpw.getHTML().includes('<strong>th</strong>ree') || tpw.getHTML()"), True)
    ed.js('void tpw.view.setSelection(tpw.view.leaves[1].start + 5)')
    ed.press('Mod+Enter')
    ed.type('---')
    ed.press('Enter')
    ed.js("void (treapwriter.insertPageBreak(tpw.view), treapwriter.changeCase(tpw.view, 'upper'))")
    eq(ed.js("tpw.view.leaves.map((r) => r.atom?.type ?? r.text)"), ['One two', 'three', 'page-break', 'line', 'page-break', ''])


@test
def plugins_and_phrases_are_taken_and_destroyed(ed):
    open_page(ed)
    mount(ed, """doc: '<pre><code class="language-javascript">const a = 1;</code></pre>',
      phrases: { 'toolbar.undo': 'Zurück', 'editor.label': 'Dokument' },
      keymap: { 'Mod-b': (view) => view.command((ctx, from, to) => treapwriter.insertText(ctx, from, to, 'KEY')) },
      plugins: [treapwriter.codeHighlight(), { name: 'p', init() { window.p = 'in'; }, destroy() { window.p = 'out'; } }]""")
    eq(ed.js("[tpw.view.root.getAttribute('aria-label'), document.querySelector('#host .tpw-toolbar button').textContent, p]"), ['Dokument', 'Zurück', 'in'])
    ed.js('tpw.focus()')
    ed.press('Mod+b')
    assert 'KEY' in text(ed), text(ed)
    ed.js('void (tpw.destroy(), treapwriter.setPhrases({}))')
    eq(ed.js('p'), 'out')
    eq(ed.js('[...CSS.highlights.keys()].length'), 0)


@test
def a_plugin_adds_an_input_rule(ed):
    open_page(ed)
    mount(ed, """doc: '', plugins: [{ inputRules: [{ regex: /->$/, apply: (view, m, from, to) =>
      view.command((ctx) => treapwriter.insertText(ctx, from, to, '→')) }] }]""")
    ed.js('tpw.focus()')
    ed.type('a 😀->')
    eq(text(ed), 'a 😀→')
    # A later event is not part of the rule's undo step.
    ed.js("void (tpw.view.setCaret(tpw.view.leaves[0].start), tpw.view.notifyChange('edit'))")
    ed.press('Mod+z')
    eq([text(ed), ed.js('tpw.view.getSelection().head - tpw.view.leaves[0].start')], ['a 😀->', 6])
    ed.press('Mod+Shift+z')
    eq([text(ed), ed.js('tpw.view.getSelection().head - tpw.view.leaves[0].start')], ['a 😀→', 5])


@test
def a_plugin_that_throws_at_start_leaves_the_page_clean(ed):
    open_page(ed)
    err = ed.js("""treapwriter.createEditor({ parent: document.getElementById('host'), ...common,
      plugins: [{ name: 'bad', init() { throw new Error('no start'); } }] }).catch((e) => e.message)""")
    eq(err, 'no start')
    eq(ed.js("document.getElementById('host').childNodes.length"), 0)


@test
def the_host_page_keeps_its_own_look(ed):
    open_page(ed)
    mount(ed, "doc: 'words'")
    eq(ed.js("(() => { const s = getComputedStyle(document.body); return [s.display, s.marginTop, s.backgroundColor, s.fontFamily, getComputedStyle(document.querySelector('h1')).boxSizing]; })()"),
       ['block', '20px', 'rgb(250, 240, 230)', 'Verdana', 'content-box'])
    # In a parent without a height the editor is as tall as its text.
    mount(ed, "doc: 'line\\n'.repeat(80)", name='other', parent='second')
    eq(ed.js("[other.ui.box.offsetHeight > 1500, other.ui.scroller.scrollHeight <= other.ui.scroller.clientHeight]"), [True, True])
    # In a parent of a given height the text scrolls and the toolbar stays.
    ed.js("tpw.setHTML('<p>line</p>'.repeat(80))")
    eq(ed.js("[tpw.ui.box.offsetHeight, tpw.ui.scroller.scrollHeight > tpw.ui.scroller.clientHeight]"), [420, True])


@test
def two_editors_share_a_page(ed):
    open_page(ed)
    mount(ed, "doc: 'alpha one'")
    mount(ed, "doc: 'beta one'", name='other', parent='second')
    ed.js('other.focus()')
    ed.press('Mod+f')
    eq(ed.js('[tpw.ui.find.isOpen, other.ui.find.isOpen]'), [False, True])
    ed.type('one')
    ed.press('Escape')
    ed.js('tpw.focus()')
    ed.type('1')
    eq([text(ed), text(ed, 'other')], ['1alpha one', 'beta one'])
    ed.js('tpw.destroy()')
    ed.js('other.focus()')
    ed.type('2')
    assert '2' in text(ed, 'other')


@test
def one_find_bar_opens_when_the_focus_is_in_no_editor(ed):
    nowhere = 'void document.activeElement.blur()'
    opened = "[tpw, other].map((e) => { const was = e.ui.find.isOpen; e.ui.find.close({ restore: false }); return was; })"
    # A bar of the whole page has every key, and yet not one pressed in another editor.
    for scope in ('', ', find: { scope: document }'):
        open_page(ed)
        mount(ed, f"doc: 'alpha one' {scope}")
        mount(ed, f"doc: 'beta one' {scope}", name='other', parent='second')
        ed.press('Mod+f')
        eq(ed.js(opened), [True, False], 'nobody has been in one')
        ed.js('other.focus()')
        ed.press('Mod+f')
        eq(ed.js(opened), [False, True])
        ed.js(nowhere)
        ed.press('Mod+f')
        eq(ed.js(opened), [False, True], 'the one the user was in last')
        ed.js(nowhere)
        ed.js("document.getElementById('second').style.display = 'none'")
        ed.press('Mod+f')
        eq(ed.js(opened), [True, False], 'the one that shows')
        ed.js("document.getElementById('second').style.display = ''; void tpw.ui.find.open()")
        ed.js("other.focus()")
        ed.js(nowhere)
        ed.press('F3')
        eq(ed.js(opened), [True, False], 'a step is for the one that is open')
        ed.js('other.destroy()')
        ed.js(nowhere)
        ed.press('Mod+f')
        eq(ed.js('tpw.ui.find.isOpen'), True)
        ed.js('tpw.destroy()')


@test
def a_right_to_left_page_does_not_turn_the_document_around(ed):
    open_page(ed)
    ed.js("document.documentElement.dir = 'rtl'")
    mount(ed, "doc: '<table><tr><td>a</td><td>b</td><td>c</td></tr></table><ul><li>one</li></ul>'")
    a, b, c, one = ed.js("tpw.view.leaves.map((r) => r.el.getBoundingClientRect().left)")
    assert a < b < c, (a, b, c)
    bullets = ed.js("tpw.view.root.querySelector('ul').getBoundingClientRect().left")
    assert one > bullets, (bullets, one)
    # The arrow to the right selects the cell on the right.
    ed.js("tpw.focus(); tpw.view.setCaret(tpw.view.leaves[1].start + 1)")
    ed.press('Shift+ArrowRight')
    eq(ed.js("[...tpw.view.root.querySelectorAll('td.tpw-cell-selected')].map((td) => td.innerText.trim())"), ['b', 'c'])
    ed.js('tpw.destroy()')


@test
def a_shared_document_is_not_replaced_behind_the_peers(ed):
    open_page(ed)
    mount(ed, "doc: 'shared'")
    out = ed.js("""(() => {
      const own = tpw.editor;
      tpw.focus();
      tpw.view.command((ctx, from, to) => treapwriter.insertText(ctx, from, to, 'x'));
      own.collabReceive(own.collabSendable().batch, true, []);
      try { tpw.setHTML('<p>mine</p>'); return 'loaded'; } catch (e) { return [e.message.includes('collaboration'), tpw.view.root.innerText.trim()]; }
    })()""")
    eq(out, [True, 'xshared'])


@test
def nor_is_one_that_nobody_has_edited_yet(ed):
    open_page(ed)
    mount(ed, "doc: 'shared'")
    ed.js('''(async () => {
      const own = new tpw.editor.constructor();
      own.load('shared', 0);
      own.collabJoin(0);
      tpw.destroy();
      window.tpw = await treapwriter.createEditor({ parent: document.getElementById('host'), editor: own });
    })()''')
    out = ed.js('''[() => tpw.setHTML('<p>mine</p>'), () => tpw.setJSON({ v: 1, blocks: [{ kind: 0, depth: 0, runs: [{ text: 'mine', author: 1 }] }] })].map((load) => {
      try { load(); return 'loaded'; } catch (e) { return e.message.includes('collaboration'); }
    })''')
    eq([out, text(ed)], [[True, True], 'shared'])


@test
def another_document_with_a_store_of_its_own_leaves_nothing_in_the_wrong_one(ed):
    open_page(ed)
    ed.js('''window.storeOf = () => {
      const all = [];
      return { all, list: async () => all.map(({ content, ...v }) => v), load: async (id) => all[id].content,
        save: async (v) => all.push({ ...v, id: all.length }) - 1, rename: async () => {} };
    }''')
    for order, wait in [('tpw.setJSON(other); tpw.ui.versions.setStore(B)', 0), ('tpw.ui.versions.setStore(B); tpw.setJSON(other)', 0),
                        ('tpw.ui.versions.setStore(B); setTimeout(() => tpw.setJSON(other), 300)', 300)]:
        ed.js('window.A = storeOf(); window.B = storeOf()')
        mount(ed, "doc: 'the other one'")
        ed.js('void (window.other = tpw.getJSON(), tpw.destroy())')
        mount(ed, "doc: 'the first one', versions: { store: A, times: { pause: 400, breath: 20, first: 20 } }")
        ed.page.wait_for_function('A.all.length === 1')
        ed.js('tpw.focus()')
        ed.type('Typed. ')
        ed.js(f'void (() => {{ {order}; }})()')
        ed.page.wait_for_timeout(wait + 100)
        ed.page.wait_for_function('B.all.length > 0')
        ed.page.wait_for_timeout(700)
        found = ed.js("[A, B].map((s) => s.all.map((v) => ['Typed', 'first', 'other'].filter((w) => v.content.includes(w)).join(' ')))")
        eq(found, [['first', 'Typed first'], ['other']], order)
        ed.js('tpw.destroy()')


@test
def the_same_document_in_another_store_is_in_it_as_it_was_once_it_is_edited(ed):
    open_page(ed)
    ed.js('''window.storeOf = () => {
      const all = [];
      return { all, list: async () => all.map(({ content, ...v }) => v), load: async (id) => all[id].content,
        save: async (v) => all.push({ ...v, id: all.length }) - 1, rename: async () => {} };
    }''')
    ed.js('window.A = storeOf(); window.B = storeOf()')
    mount(ed, "doc: 'text', versions: { store: A, times: { pause: 300, breath: 20, first: 20 } }")
    ed.js('void (tpw.ui.versions.setStore(B), tpw.focus())')
    ed.type('New ')
    ed.page.wait_for_function('B.all.length === 2')
    eq(ed.js("B.all.map((v) => v.content.includes('New'))"), [False, True])


@test
def a_composition_is_given_up_when_another_document_opens(ed):
    open_page(ed)
    mount(ed, "doc: 'word'")
    ed.js('tpw.focus()')
    s = ed.page.context.new_cdp_session(ed.page)
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    ed.js("tpw.setHTML('<p>next</p>')")
    s.send('Input.insertText', {'text': 'Z'})
    ed.page.wait_for_timeout(50)
    got = text(ed)
    assert 'next' in got and 'に' not in got, got
    eq(ed.js('tpw.editor.textContent(0, tpw.editor.len()).trim()'), got)



@test
def a_command_need_not_say_where_the_selection_goes(ed):
    open_page(ed)
    mount(ed, "doc: '<p>me and you</p>'")
    ed.js("window.kinds = []; tpw.on('change', (e) => kinds.push(e?.kind ?? 'change')); tpw.focus(); tpw.view.setSelection(tpw.view.leaves[0].start + 3, tpw.view.leaves[0].start + 6)")
    picked = lambda: ed.js("(() => { const { anchor, head } = tpw.view.getSelection(); return tpw.editor.textContent(Math.min(anchor, head), Math.max(anchor, head)); })()")
    marked = "[...tpw.view.root.querySelectorAll('[data-x-mention]')].map((e) => e.textContent)"
    mark = "ctx.editor.setMarkAttr(from, to, 'x-mention', 'u1', ctx.author, ctx.now())"
    # As the README has it, and with whatever a core call returns.
    for i, fn in enumerate((f'(ctx, from, to) => {{ {mark}; }}', f'(ctx, from, to) => {mark}', f'(ctx, from, to) => {{ {mark}; return null; }}')):
        eq(ed.js(f'tpw.view.command({fn})'), True, fn)
        eq([ed.js(marked), picked(), ed.js('kinds.length')], [['and'], 'and', 2 * i + 1], fn)
        ed.js('tpw.view.undo()')
        eq([ed.js(marked), picked()], [[], 'and'], fn)
    # The selection stays on its text, and all of it is one step.
    before = text(ed)
    eq(ed.js("""tpw.view.command((ctx, from) => {
      ctx.editor.applyEdit(from, from, 'one ', ctx.author, ctx.now());
      ctx.editor.applyEdit(from, from, 'two ', ctx.author, ctx.now());
    })"""), True)
    eq([text(ed), picked()], ['me two one and you', 'and'])
    ed.js('tpw.view.undo()')
    eq([text(ed), picked()], [before, 'and'])
    # What was done before an error is there to see and to undo.
    ed.js("""() => { try { tpw.view.command((ctx, from) => { ctx.editor.applyEdit(from, from, 'x', ctx.author, ctx.now()); throw new Error('no'); }); } catch (e) { window.said = e.message; } }""")
    eq([ed.js('said'), text(ed)], ['no', 'me xand you'])
    ed.js('tpw.view.undo()')
    eq(text(ed), before)
    n = ed.js('kinds.length')
    eq(ed.js('[tpw.view.command(() => {}), tpw.view.command(() => true), kinds.length]'), [False, False, n])


# What Tailwind's preflight and the older reset of Eric Meyer do to the
# elements a document has.
PREFLIGHT = """*, ::before, ::after { box-sizing: border-box; margin: 0; padding: 0; border: 0 solid; }
  h1, h2, h3, h4, h5, h6 { font-size: inherit; font-weight: inherit; } a { color: inherit; text-decoration: inherit; }
  ol, ul, menu { list-style: none; } sub, sup { font-size: 75%; line-height: 0; position: relative; vertical-align: baseline; }
  sub { bottom: -0.25em; } sup { top: -0.5em; } button, input, select { font: inherit; }"""
MEYER = """div, span, h1, h2, h3, h4, h5, h6, p, blockquote, pre, a, code, del, em, img, ins, s, strong, sub, sup, b, u, i, ol, ul, li,
  table, tbody, thead, tr, th, td { margin: 0; padding: 0; border: 0; font-size: 100%; font: inherit; vertical-align: baseline; } ol, ul { list-style: none; }"""


@test
def a_reset_on_the_host_page_leaves_the_document_as_it_is(ed):
    doc = ''.join(f'<h{n}>Heading</h{n}>' for n in range(1, 7)) + """<p>a <b>b</b> <i>c</i> <u>d</u> <s>e</s> <code>f</code> <a href="https://a.example">g</a></p>
      <blockquote>quote</blockquote><pre>code</pre><ul><li>one<ul><li>two<ul><li>three<ul><li>four</li></ul></li></ul></li></ul></li></ul>
      <ol><li>one<ol><li>two<ol><li>three</li></ol></li></ol></li></ol><table><tr><th>h</th></tr><tr><td>c</td></tr></table><p>$$x_1^2$$</p>"""
    looks = """() => [...document.querySelectorAll('#host :is(.tpw-dom :not(tbody, tr), .tpw-fmt-row :is(b, i, u, s, sub, sup))')].map((e) => {
      const s = getComputedStyle(e);
      return [e.nodeName, ...['fontSize', 'fontWeight', 'fontStyle', 'listStyleType', 'listStylePosition', 'verticalAlign', 'textDecorationLine', 'color', 'position', 'marginTop', 'marginBottom', 'paddingLeft'].map((k) => s[k])].join(' ');
    })"""
    seen = {}
    for name, css in {'none': '/**/', 'preflight': PREFLIGHT, 'layer': '@layer base {' + PREFLIGHT + '}', 'meyer': MEYER}.items():
        open_page(ed)
        ed.page.add_style_tag(content=css)
        mount(ed, f'doc: {json.dumps(doc)}')
        seen[name] = ed.js(looks)
    assert any('disc' in s for s in seen['none']) and any(s.startswith('H1') and ' 700 ' in s for s in seen['none'])
    for name in ('preflight', 'layer', 'meyer'):
        eq([(a, b) for a, b in zip(seen['none'], seen[name]) if a != b], [], name)



def paper(ed):
    """The size of the sheets a print of the page comes out on."""
    if FIREFOX:
        raise Unsupported('Firefox takes the size of the sheet from no page with a name')
    ed.page.emulate_media(media='print')
    data = ed.page.pdf(prefer_css_page_size=True)
    ed.page.emulate_media(media='screen')
    return {tuple(round(float(x)) for x in m.split()) for m in re.findall(rb'/MediaBox ?\[ ?([^\]]*?) ?\]', data)}


@test
def the_stylesheet_leaves_the_host_page_alone(ed):
    looks = """() => ['bar', 'button', 'badge', 'stats'].map((id) => {
      const s = getComputedStyle(document.getElementById(id));
      return [...s].filter((k) => !k.startsWith('--')).map((k) => `${id} ${k}: ${s.getPropertyValue(k)}`);
    })"""
    seen = {}
    for name in ('with', 'without'):
        open_page(ed)
        ed.js("""() => document.body.insertAdjacentHTML('afterbegin', `<div class="toolbar" id="bar"><button id="button" class="active">Host</button>
          <select><option>a</option></select><span class="sep">x</span></div><span class="badge wasm" id="badge">new</span><p class="stats" id="stats">numbers of the host</p>`)""")
        if name == 'without':
            ed.js("""document.querySelector('link[href$="treapwriter.css"]').remove()""")
        seen[name] = {}
        for media in ('screen', 'print'):
            ed.page.emulate_media(media=media)
            seen[name][media] = ed.js(looks)
        seen[name]['paper'] = paper(ed)
    for media in ('screen', 'print'):
        eq([(a, b) for x, y in zip(seen['with'][media], seen['without'][media]) for a, b in zip(x, y) if a != b], [], media)
    eq(seen['with']['paper'], seen['without']['paper'])
    # A page the editor fills is printed on A4 as before.
    ed.open()
    eq(paper(ed), {(0, 0, 595, 842)})


@test
def every_rule_of_the_stylesheet_is_for_the_editor(ed):
    open_page(ed)
    eq(ed.js("""() => {
      const bad = [];
      const walk = (rules) => {
        for (const r of rules) {
          if (r.styleSheet) walk(r.styleSheet.cssRules);
          else if (r instanceof CSSPageRule) r.selectorText.includes('tpw-') || bad.push('@page');
          else if (r.selectorText) bad.push(...r.selectorText.split(/,(?![^(]*\\))/).filter((s) => !/\\.tpw-|^ *:(root|host)/.test(s)));
          else if (r.cssRules && !(r instanceof CSSKeyframesRule)) walk(r.cssRules);
        }
      };
      walk([...document.styleSheets].find((s) => s.href?.endsWith('treapwriter.css')).cssRules);
      return bad;
    }"""), [])


@test
def text_typed_beside_an_atom_laid_out_as_a_block_is_kept(ed):
    texts = "tpw.editor.blocks(0, 9).map((b) => b.text)"
    alone, among = '<p>embed:abc</p>', '<p>before</p><p>embed:abc</p><p>after</p>'
    for style in ('block', 'flex', 'table'):
        for doc, key, want in [
            (alone, 'Enter', ['embed:abc', 'zq']), (alone, 'ArrowRight', ['embed:abc', 'zq']), (alone, 'ArrowLeft', ['zq', 'embed:abc']),
            (among, 'Enter', ['before', 'embed:abc', 'zq', 'after']), (among, 'ArrowRight', ['before', 'embed:abc', 'zq', 'after']),
            (among, 'ArrowLeft', ['before', 'zq', 'embed:abc', 'after']),
        ]:
            open_page(ed)
            ed.page.add_style_tag(content=f'.mine {{ display: {style}; width: 50%; margin: 0 auto; }}')
            mount(ed, f'''doc: '{doc}', atoms: {{ embed: {{
              match: ({{ text }}) => (text.startsWith('embed:') ? {{ id: text.slice(6) }} : null),
              toDOM: (atom, view) => (window.made = Object.assign(view.doc.createElement('div'), {{ className: 'mine', textContent: atom.id }})),
            }} }}''')
            ed.js('tpw.focus()')
            ed.page.locator('.mine').click()
            ed.press(key)
            ed.type('zq')
            ed.page.wait_for_function(f"{texts}.join().includes('zq')", timeout=3000)
            eq(ed.js(texts), want, f'{style} {key}')
    # What plugins.md says of finding the atom from the element, and the look it had.
    at = ed.js('''(() => {
      const row = tpw.view.leaves.find((r) => r.atom);
      const [el, page] = [made, tpw.view.root].map((n) => n.getBoundingClientRect());
      return { start: tpw.view.domToPos(made.parentNode, 0) - row.start, end: tpw.view.domToPos(made, 0) - row.start - row.len,
        middle: Math.abs(el.left + el.right - page.left - page.right) < 3, half: el.width / made.closest('p').offsetWidth };
    })()''')
    eq(at, {'start': 0, 'end': 0, 'middle': True, 'half': 0.5})


@test
def a_highlight_name_that_css_does_not_take_harms_no_other_plugin(ed):
    open_page(ed)
    mount(ed, "doc: 'text here'")
    said = ed.js("""(() => { try { tpw.view.use({ highlights: { 'my name': 'color: red' }, keymap: { x: () => true } }); return 'used'; } catch (e) { return e.message; } })()""")
    assert 'my name' in said, said
    ed.js("""void tpw.view.use({ highlights: { mine: 'color: red' }, decorate: (view, { from }) => [{ from: from + 1, to: from + 3, name: 'mine' }] })""")
    ed.js('tpw.focus()')
    ed.type('x')
    eq(text(ed), 'xtext here', 'the plugin that was refused has no keys')
    if not FIREFOX or ed.js("'highlights' in CSS"):
        ed.page.wait_for_function("[...CSS.highlights.keys()].some((name) => name.endsWith('-mine'))")


@test
def a_plugin_whose_init_throws_is_out_again(ed):
    open_page(ed)
    mount(ed, "doc: 'text'")
    said = ed.js("""(() => {
      window.ended = 0;
      const broken = { keymap: { x: () => { window.pressed = true; return true; } }, init() { throw new Error('no start'); }, destroy() { ended++; } };
      try { tpw.view.use(broken); return 'used'; } catch (e) { return e.message; }
    })()""")
    eq([said, ed.js('ended')], ['no start', 1])
    ed.js('tpw.focus()')
    ed.type('x')
    eq([ed.js('window.pressed'), text(ed)], [None, 'xtext'])
    ed.js('tpw.destroy()')
    eq(ed.js('ended'), 1)


@test
def a_plugin_that_fails_to_hear_of_the_mode_does_not_stop_the_change(ed):
    open_page(ed)
    mount(ed, "doc: 'text'")
    ed.js("""void (() => {
      window.heard = [];
      tpw.view.use({ name: 'broken', modeChanged() { throw new Error('mode'); }, readOnlyChanged() { throw new Error('lock'); } });
      tpw.view.use({ modeChanged: (v, mode) => heard.push(mode), readOnlyChanged: (v, on) => heard.push(on) });
      tpw.on('selectionChange', () => heard.push('selection'));
    })()""")
    ed.js("tpw.view.setMode('suggest')")
    ed.js("tpw.view.setMode('view')")
    ed.js("tpw.setReadOnly(false)")
    eq(ed.js('heard'), ['suggest', 'selection', True, 'view', 'selection', False, 'suggest', 'selection'])
    eq(ed.js('tpw.view.mode'), 'suggest')


@test
def a_command_that_only_selects_reports_no_change(ed):
    open_page(ed)
    mount(ed, "doc: 'some text', onTransaction: (e) => (window.told ??= []).push(e.kind)")
    start = ed.js('tpw.view.leaves[0].start')
    ed.js("tpw.focus()")
    eq(ed.js("(s) => tpw.view.command(() => ({ anchor: s + 2, head: s + 4 }))", start), True)
    eq(ed.js('[window.told ?? [], tpw.editor.canUndo(), tpw.view.getSelection()]'), [[], False, {'anchor': start + 2, 'head': start + 4}])
    # Edits that change no text, on their own and as part of the step before.
    ed.js("(s) => tpw.view.command((ctx) => { ctx.editor.toggleMark(s, s + 4, 1, true, 1, ctx.now()); return { anchor: s, head: s }; }, 'mark')", start)
    ed.js("(s) => tpw.view.command((ctx) => { ctx.editor.setBlockAttr(s, s, 'x-a', 'b', 1, ctx.now()); return { anchor: s, head: s }; }, 'block')", start)
    eq(ed.js('told'), ['mark', 'block'])


@test
def what_is_hidden_does_not_show_whatever_its_layout(ed):
    open_page(ed)
    mount(ed, "doc: '<h1>T</h1><p>text</p>', comments: true, suggestions: true, wordCount: true")
    ed.js('''void (() => {
      const button = document.createElement('button');
      const input = Object.assign(document.createElement('input'), { type: 'file', hidden: true });
      document.body.prepend(button, input);
      treapwriter.attachExport(() => tpw.view, button, input);
      button.click();
    })()''')
    eq(ed.js("'tpwExport' in window"), False, 'the page has its own names')
    shown = ed.js("[...document.querySelectorAll('.tpw-file-menu button')].filter((b) => b.checkVisibility()).map((b) => b.textContent)")
    eq([len(shown) > 5, [s for s in shown if 'ersion' in s]], [True, []])
    eq(ed.js('''() => [...document.querySelectorAll('[class*="tpw-"], [class*="tpw-"] *')]
      .filter((el) => el instanceof HTMLElement && !el.closest('.tpw-dom'))
      .filter((el) => {
        const was = el.hidden;
        el.hidden = true;
        const shows = getComputedStyle(el).display !== 'none';
        el.hidden = was;
        return shows;
      }).map((el) => `${el.localName}.${el.className}`)'''), [])


@test
def print_is_dark_on_white_on_a_dark_page(ed):
    doc = '<p>text <a href="https://a.example">link</a> <code>x</code></p><blockquote>quote</blockquote><pre>code</pre>'
    looks = """() => [...document.querySelectorAll('#host .tpw-dom, #host .tpw-dom *')].map((e) => {
      const s = getComputedStyle(e);
      return [e.nodeName, s.color, s.backgroundColor, s.borderLeftColor].join(' ');
    })"""
    seen = {}
    for how, css in {'light': '/**/', 'root': ':root { color-scheme: dark; }', 'wrapper': '#host { color-scheme: dark; }', 'system': ':root { color-scheme: light dark; }'}.items():
        ed.page.emulate_media(media='screen', color_scheme='dark')
        open_page(ed)
        ed.page.add_style_tag(content=css)
        mount(ed, f'doc: {json.dumps(doc)}')
        ed.page.emulate_media(media='print')
        seen[how] = ed.js(looks)
    for how in ('root', 'wrapper', 'system'):
        eq(seen[how], seen['light'], how)


@test
def a_shadow_root_keeps_the_caret_on_its_text_and_a_drop_under_the_pointer(ed):
    """A page that keeps the editor in a shadow root, as a web component does,
    has that component as its active element and never the text itself."""
    open_page(ed)
    ed.js("""(async () => {
      const shell = document.createElement('div');
      document.body.appendChild(shell);
      const box = document.createElement('div');
      shell.attachShadow({ mode: 'open' }).appendChild(box);
      window.tpw = await treapwriter.createEditor({ parent: box, ...common, doc: '<p>Hello world</p><p>second line</p>' });
    })()""")
    ed.js('tpw.focus()')
    ed.js('tpw.view.setCaret(tpw.view.leaves[1].start + 3)')
    eq(ed.js('tpw.view.hasFocus()'), True)
    # Text nobody here typed, as a peer's would be, in front of the caret.
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(tpw.view.leaves[1].start, tpw.view.leaves[1].start, 'AB', 2, 0, -1))")
    shown = ed.js("""(() => {
      const s = document.getSelection();
      return tpw.view.domToPos(s.focusNode, s.focusOffset) - tpw.view.leaves[1].start;
    })()""")
    eq(shown, 5, 'the caret the browser shows is still behind "sec"')
    ed.press('ArrowRight')
    ed.type('X')
    eq(ed.js('tpw.view.leaves[1].text'), 'ABsecoXnd line')
    # What is dropped goes in under the pointer, which the browser only finds
    # in a shadow root when told to look there.
    ed.js("""(() => {
      const t = tpw.view.leaves[0].el.firstChild;
      const r = document.createRange();
      r.setStart(t, 5); r.setEnd(t, 6);
      const b = r.getBoundingClientRect();
      const dt = new DataTransfer();
      dt.setData('text/plain', ' dear');
      for (const type of ['dragover', 'drop']) {
        tpw.view.leaves[0].el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, clientX: b.left + 1, clientY: b.top + b.height / 2, bubbles: true, cancelable: true, composed: true }));
      }
    })()""")
    eq(ed.js('tpw.view.leaves[0].text'), 'Hello dear world')
    ed.js('tpw.destroy()')


@test
def an_editor_that_is_not_in_the_page_does_not_scroll_it(ed):
    ed.page.goto(f'{BASE}/e2e/embed.html')
    ed.page.wait_for_function('window.treapwriter')
    got = ed.js("""async (backend) => {
      document.body.insertAdjacentHTML('beforeend', '<div style="height: 3000px"></div>');
      const parent = document.createElement('div');
      window.tpw = await treapwriter.createEditor({ parent, backend, doc: '<p>one two</p><p>three</p>', comments: true });
      const { view } = tpw;
      const typed = (ctx, from, to) => {
        ctx.editor.applyEdit(from, to, 'x', 1, 0);
        return { anchor: from + 1, head: from + 1 };
      };
      const places = [];
      const act = (how) => {
        scrollTo(0, 1000);
        how();
        places.push(scrollY);
      };
      const all = () => {
        act(() => view.command(typed));
        act(() => view.setSelection(view.leaves[1].start));
        act(() => { tpw.ui.find.open(); tpw.ui.find.input.value = 'three'; tpw.ui.find.step(1); });
        tpw.ui.find.close();
      };
      all();
      // Nor one that is there and hidden.
      parent.style.display = 'none';
      document.body.append(parent);
      all();
      return [places, view.root.textContent.includes('x')];
    }""", ed.backend)
    eq(got, [[1000] * 6, True])
    ed.js("(() => { const p = tpw.view.root.closest('.tpw-editor').parentElement; p.style.display = ''; tpw.view.setSelection(tpw.view.leaves[0].start); })()")
    assert ed.js("(() => { const r = tpw.view.root.getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; })()"), 'one that shows is scrolled to'


if __name__ == '__main__':
    run()
