"""Requirement 3: IME composition runs natively and is read back after.

No real IME device is available here. Every composition in this file is
simulated through Chrome's DevTools protocol: Input.imeSetComposition updates
the composing text, Input.insertText commits it, and a key the IME swallows
is a rawKeyDown with keyCode 229. That drives Blink's real composition code,
but not the event orders of Safari, Firefox or an Android keyboard.
"""
from harness import test, eq, run

LAST = 'Type anywhere. Tab and Shift+Tab move between table cells.'


def cdp(ed):
    return ed.page.context.new_cdp_session(ed.page)


def comp(s, text):
    s.send('Input.imeSetComposition', {'text': text, 'selectionStart': len(text), 'selectionEnd': len(text)})


def commit(s, text):
    s.send('Input.insertText', {'text': text})


def ime_key(s, key='Process', **extra):
    """A keydown the IME takes: keyCode 229 and no text of its own."""
    s.send('Input.dispatchKeyEvent', {'type': 'rawKeyDown', 'windowsVirtualKeyCode': 229, 'key': key, 'code': '', **extra})


def composing(ed):
    return ed.js('!!tpw.view.composing')


def fresh(ed, *lines):
    """Replaces the document with plain paragraphs."""
    ed.open()
    ed.js("""(text) => {
      tpw.editor.load(text, 0);
      tpw.view.refresh();
      tpw.view.focus();
      tpw.view.setCaret(tpw.view.index.firstLeaf().start);
    }""", '\n'.join(lines))
    return ed


def atom(ed, kind):
    return ed.js("""(kind) => {
      const r = tpw.view.leaves.find((r) => r.atom && r.atom.type === kind);
      return { start: r.start, len: r.len, text: r.text };
    }""", kind)


@test
def ime_composition_commits_through_model(ed):
    ed.open()
    ed.caret('Bullets', 6)
    s = cdp(ed)
    el_before = ed.js("(() => { window.__li = document.querySelector('#editor ul > li'); return true; })()")
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    s.send('Input.imeSetComposition', {'text': 'にほ', 'selectionStart': 2, 'selectionEnd': 2})
    mid = ed.js("""(() => ({
      composing: !!tpw.view.composing,
      model: tpw.view.leaves.find((r) => r.text.startsWith('Bullet')).text,
      dom: document.querySelector('#editor ul > li').textContent,
      same: window.__li === document.querySelector('#editor ul > li'),
    }))()""")
    assert mid['composing'], 'the view knows a composition is running'
    eq(mid['model'], 'Bullets group into one list', 'the model waits for the commit')
    eq(mid['dom'], 'Bulletにほs group into one list', 'the browser shows the composition')
    assert mid['same'], 'the composing block element is never replaced'
    s.send('Input.insertText', {'text': '日本'})
    eq(ed.leaf('Bullet')['text'], 'Bullet日本s group into one list')
    eq(ed.sel()['head'], ed.leaf('Bullet')['start'] + 8)
    eq(ed.js("document.querySelector('#editor ul > li').textContent"), 'Bullet日本s group into one list')
    eq(ed.dom_sel()['head'], ed.sel()['head'])
    # One undo step removes the committed text.
    ed.press('Mod+z')
    eq(ed.leaf('Bullet')['text'], 'Bullets group into one list')


@test
def composition_survives_remote_render(ed):
    """A re-render while composing (a remote edit elsewhere) keeps the block."""
    ed.open()
    ed.caret('Bullets', 6)
    s = cdp(ed)
    ed.js("window.__li = document.querySelector('#editor ul > li')")
    s.send('Input.imeSetComposition', {'text': 'ka', 'selectionStart': 2, 'selectionEnd': 2})
    ed.js("""(() => {
      const t = tpw.view.leaves.find((r) => r.text.startsWith('Numbered'));
      tpw.editor.applyEdit(t.start, t.start, 'R ', 2, Date.now(), -1);
      tpw.view.refresh();
    })()""")
    same = ed.js("window.__li === document.querySelector('#editor ul > li')")
    assert same, 'the composing block element survives a refresh'
    s.send('Input.insertText', {'text': 'か'})
    eq(ed.leaf('Bullet')['text'], 'Bulletかs group into one list')
    eq(ed.leaf('R Numbered')['text'], 'R Numbered items count themselves')


@test
def foreign_text_mutation_is_read_back(ed):
    """A DOM text change the view did not make (an extension, a test) lands in the model."""
    ed.open()
    ed.caret('Bullets', 0)
    ed.js("""(() => {
      const t = document.querySelector('#editor ul > li').firstChild;
      t.data = t.data.replace('group', 'GROUP');
    })()""")
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text.includes('GROUP'))", timeout=2000)
    eq(ed.leaf('Bullets')['text'], 'Bullets GROUP into one list')
    # The edit is undoable like any other.
    ed.press('Mod+z')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list')


@test
def a_foreign_change_elsewhere_does_not_format_the_next_typed_text(ed):
    fresh(ed, 'a bold word', 'plain')
    r = ed.leaf('a bold')
    ed.select(r['start'] + 2, r['start'] + 6)
    ed.press('Mod+b')
    ed.caret('plain', None)
    ed.js("document.querySelector('#editor strong').firstChild.data = ''")
    ed.page.wait_for_function("tpw.view.leaves[0].text === 'a  word'", timeout=2000)
    ed.type('x')
    eq(ed.js("document.querySelectorAll('#editor > p')[1].innerHTML"), 'plainx')


@test
def foreign_markup_is_replaced_by_model(ed):
    """Markup a browser invents (execCommand, spellcheck widgets) is dropped on the re-render."""
    ed.open()
    ed.js("""(() => {
      const li = document.querySelector('#editor ul > li');
      const b = document.createElement('font');
      b.textContent = 'Hi ';
      li.insertBefore(b, li.firstChild);
    })()""")
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text.startsWith('Hi '))", timeout=2000)
    eq(ed.leaf('Hi ')['text'], 'Hi Bullets group into one list')
    eq(ed.js("document.querySelectorAll('#editor font').length"), 0)


@test
def ime_key_without_a_composition_edits_nothing(ed):
    """The Convert key of a Japanese keyboard arrives as keyCode 229 and
    need not start a composition; the selected word stays."""
    ed.open()
    r = ed.leaf('Type anywhere')
    ed.select(r['start'] + 5, r['start'] + 13)
    ime_key(cdp(ed), 'Convert')
    eq(ed.leaf('Type')['text'], LAST)
    eq(ed.sel(), {'anchor': r['start'] + 5, 'head': r['start'] + 13})
    eq(composing(ed), False)


@test
def ime_key_then_backspace_deletes_only_the_selection(ed):
    """Android keyboards send keyCode 229 and then deleteContentBackward."""
    ed.open()
    r = ed.leaf('Type anywhere')
    ed.select(r['start'] + 5, r['start'] + 13)
    ime_key(cdp(ed), 'Unidentified', commands=['deleteBackward'])
    eq(ed.leaf('Type')['text'], 'Type . Tab and Shift+Tab move between table cells.')
    eq(ed.sel()['head'], r['start'] + 5)


@test
def composition_over_several_blocks_replaces_the_selection(ed):
    """No keyCode 229 comes first here, as with dictation or handwriting."""
    fresh(ed, 'alpha one', 'beta two', 'gamma three')
    original = ed.texts()
    ed.select(ed.leaf('alpha')['start'] + 5, ed.leaf('gamma')['start'] + 5)
    s = cdp(ed)
    comp(s, 'hello')
    eq(ed.js("[...document.querySelectorAll('#editor > p')].map((p) => p.textContent)"), ['alphahello three'])
    assert composing(ed), 'the composition runs on in the joined block'
    commit(s, 'hello')
    eq(ed.texts(), ['alphahello three'])
    eq(composing(ed), False)
    eq(ed.sel()['head'], ed.leaf('alpha')['start'] + 10)
    ed.type(' more')
    eq(ed.texts(), ['alphahello more three'], 'typing after the commit goes in in order')
    eq(ed.dom_sel()['head'], ed.leaf('alpha')['start'] + 15)
    for _ in range(3):
        if ed.texts() == original:
            break
        ed.press('Mod+z')
    eq(ed.texts(), original, 'undo brings the three paragraphs back')


@test
def recomposing_a_range_that_crosses_blocks_goes_through_the_model(ed):
    """A keyboard may take existing text back into the composition, and
    that range can run over a block boundary (replacementStart/End)."""
    fresh(ed, 'alpha one', 'beta two', 'gamma')
    original = ed.texts()
    ed.caret('beta', 2)
    s = cdp(ed)
    s.send('Input.imeSetComposition', {'text': 'X', 'selectionStart': 1, 'selectionEnd': 1,
                                      'replacementStart': 6, 'replacementEnd': 12})
    eq(ed.js("[...document.querySelectorAll('#editor > p')].map((p) => p.textContent)"), ['alpha Xeta two', 'gamma'])
    commit(s, 'XY')
    eq(ed.texts(), ['alpha XYeta two', 'gamma'])
    eq(ed.sel()['head'], ed.leaf('alpha')['start'] + 8)
    ed.type('Z')
    eq(ed.texts(), ['alpha XYZeta two', 'gamma'])
    for _ in range(3):
        if ed.texts() == original:
            break
        ed.press('Mod+z')
    eq(ed.texts(), original)


@test
def changes_to_other_blocks_mid_composition_are_read_back_with_it(ed):
    """Nothing re-renders while the IME is working; every block the DOM
    changed in is read back when the composition ends, as one undo step."""
    fresh(ed, 'alpha one', 'beta two', 'gamma')
    ed.caret('alpha', 5)
    s = cdp(ed)
    comp(s, 'abc')
    ed.js("document.querySelectorAll('#editor > p')[2].firstChild.data = 'GAMMA'")
    ed.page.wait_for_timeout(50)
    eq(ed.texts(), ['alpha one', 'beta two', 'gamma'], 'the model waits for the commit')
    assert composing(ed)
    commit(s, 'abc')
    eq(ed.texts(), ['alphaabc one', 'beta two', 'GAMMA'])
    eq(ed.sel()['head'], ed.leaf('alpha')['start'] + 8)
    ed.press('Mod+z')
    eq(ed.texts(), ['alpha one', 'beta two', 'gamma'])


@test
def composition_over_selected_cells_replaces_the_anchor_cell(ed):
    ed.open()
    ed.caret('Name', None)
    ed.press('Shift+ArrowRight')
    assert ed.js('tpw.view.cells.active'), 'two cells are selected'
    s = cdp(ed)
    comp(s, 'に')
    commit(s, '日')
    eq(ed.js("[...document.querySelector('#editor table').rows[0].cells].map((c) => c.textContent)"), ['日', 'Role', 'Notes'])
    eq(ed.leaf('日')['text'], '日')
    eq(ed.leaf('Role')['text'], 'Role')
    eq(ed.sel()['head'], ed.leaf('日')['start'] + 1)


@test
def composition_input_with_no_start_event_is_tracked_from_its_first_input(ed):
    """Synthetic events: Chrome always sends compositionstart first, so the
    case of a browser that does not can only be staged."""
    fresh(ed, 'alpha one', 'beta two')
    ed.select(ed.leaf('alpha')['start'] + 5, ed.leaf('beta')['start'] + 4)
    ed.js("""() => document.getElementById('editor').dispatchEvent(new InputEvent('beforeinput',
      { inputType: 'insertCompositionText', data: 'x', isComposing: true, bubbles: true, cancelable: false }))""")
    eq(ed.texts(), ['alpha two'], 'the selection across blocks is deleted through the model')
    assert composing(ed)
    ed.js("""() => {
      const s = document.getSelection();
      s.focusNode.insertData(s.focusOffset, 'x');
      document.getElementById('editor').dispatchEvent(new CompositionEvent('compositionend', { data: 'x', bubbles: true }));
    }""")
    eq(ed.texts(), ['alphax two'])
    eq(composing(ed), False)


@test
def composition_over_a_selection_in_one_block_is_left_to_the_browser(ed):
    ed.open()
    r = ed.leaf('Type anywhere')
    ed.select(r['start'] + 5, r['start'] + 13)
    s = cdp(ed)
    comp(s, 'に')
    eq(ed.leaf('Type')['text'], LAST, 'the model waits for the commit')
    commit(s, '日')
    eq(ed.leaf('Type')['text'], 'Type 日. Tab and Shift+Tab move between table cells.')
    ed.press('Mod+z')
    eq(ed.leaf('Type')['text'], LAST)
    eq(ed.sel(), {'anchor': r['start'] + 5, 'head': r['start'] + 13})


@test
def enter_mid_composition_commits_then_splits(ed):
    ed.open()
    n = len(ed.texts())
    ed.caret('Type anywhere', 4)
    s = cdp(ed)
    comp(s, 'abc')
    s.send('Input.dispatchKeyEvent', {'type': 'keyDown', 'windowsVirtualKeyCode': 13, 'key': 'Enter', 'code': 'Enter',
                                      'text': '\r', 'commands': ['insertNewline']})
    eq(ed.texts()[-2:], ['Typeabc', LAST[4:]], 'the composed text is kept and the block splits after it')
    eq(len(ed.texts()), n + 1)
    eq(composing(ed), False)
    eq(ed.sel()['head'], ed.leaf(' anywhere')['start'])
    eq(ed.js("[...document.querySelectorAll('#editor > p')].slice(-2).map((p) => p.textContent)"), ['Typeabc', LAST[4:]])
    ed.type('Q')
    eq(ed.texts()[-1], 'Q' + LAST[4:])


@test
def typing_through_a_composition_the_browser_dropped_keeps_its_order(ed):
    """Chrome ends a composition without compositionend when its text node
    is replaced under it. The view must not go on believing in it."""
    ed.open()
    ed.caret('Type anywhere', 4)
    s = cdp(ed)
    comp(s, 'abc')
    ed.js("""(() => {
      const el = tpw.view.leaves.find((r) => r.text.startsWith('Type anywhere')).el;
      el.textContent = el.textContent;
    })()""")
    box = ed.js("(() => { const r = document.querySelector('#editor h2').getBoundingClientRect(); return [r.left + 20, r.top + 8]; })()")
    ed.page.mouse.click(*box)
    ed.type('HELLO')
    eq(composing(ed), False)
    h2 = ed.leaves()[2][1]
    assert 'HELLO' in h2 and h2.replace('HELLO', '') == 'Lists', h2
    eq(ed.js("document.querySelector('#editor h2').textContent"), h2)
    eq(ed.texts()[-1], 'Typeabc' + LAST[4:], 'what was composed so far is kept')


@test
def a_key_the_composition_did_not_take_ends_it(ed):
    """beforeinput with isComposing false while the view still composes."""
    ed.open()
    ed.caret('Type anywhere', 4)
    s = cdp(ed)
    comp(s, 'abc')
    ed.type('Q')
    eq(composing(ed), False)
    eq(ed.texts()[-1], 'TypeabcQ' + LAST[4:])
    ed.type('HELLO')
    eq(ed.texts()[-1], 'TypeabcQHELLO' + LAST[4:])
    eq(ed.dom_sel()['head'], ed.leaf('Typeabc')['start'] + 13)


@test
def composition_ends_when_its_block_leaves_the_document(ed):
    ed.open()
    n = len(ed.texts())
    ed.caret('Type anywhere', 4)
    s = cdp(ed)
    comp(s, 'abc')
    # A script removes the composing element: nothing was committed, and
    # the model still has the block.
    ed.js("tpw.view.leaves.find((r) => r.text.startsWith('Type anywhere')).el.remove()")
    ed.page.wait_for_function('!tpw.view.composing', timeout=2000)
    eq(ed.texts()[-1], LAST)
    eq(ed.js("document.querySelector('#editor').lastElementChild.textContent"), LAST)
    # An edit that deletes the composing block (a peer's, say) takes the
    # composition with it at once.
    ed.caret('Type anywhere', 4)
    comp(s, 'xyz')
    assert composing(ed)
    ed.js("""(() => {
      const r = tpw.view.leaves.find((r) => r.text.startsWith('Type anywhere'));
      const sentinel = tpw.view.index.model === 'newline' ? 0 : 1;
      tpw.editor.applyEdit(r.start - 1, r.start + r.len + sentinel, '', 2, Date.now(), -1);
      tpw.view.refresh();
    })()""")
    eq(composing(ed), False)
    eq(len(ed.texts()), n - 1)
    ed.caret('Lists', 5)
    ed.type('HELLO')
    eq(ed.leaves()[2][1], 'ListsHELLO')


@test
def composition_beside_an_image_gets_its_own_paragraph(ed):
    ed.open()
    n = len(ed.texts())
    img = atom(ed, 'image')
    ed.select(img['start'] + img['len'], img['start'] + img['len'])
    s = cdp(ed)
    comp(s, 'に')
    commit(s, '日')
    texts = ed.texts()
    i = texts.index(img['text'])
    eq(texts[i + 1], '日', 'the text went into a paragraph of its own after the image')
    eq(len(texts), n + 1)
    eq(ed.js("document.querySelectorAll('#editor img.tpw-image').length"), 1)
    eq(ed.sel()['head'], ed.leaf('日')['start'] + 1)
    eq(ed.dom_sel()['head'], ed.sel()['head'])
    # Before a formula the new paragraph goes above it.
    math = atom(ed, 'math')
    ed.select(math['start'], math['start'])
    comp(s, 'ほ')
    commit(s, '本')
    texts = ed.texts()
    j = texts.index(math['text'])
    eq(texts[j - 1], '本')
    eq(len(texts), n + 2)
    eq(ed.js("document.querySelectorAll('#editor .tpw-math').length"), 1)
    eq(ed.sel()['head'], ed.leaf('本')['start'] + 1)
    # One undo per commit takes each paragraph away again.
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(len(ed.texts()), n)
    eq(ed.js("document.querySelectorAll('#editor img.tpw-image').length"), 1)


@test
def composition_over_a_clicked_atom_replaces_it(ed):
    """The browser cannot compose over an element that is not editable: it
    moved on to another block and overwrote that one."""
    for kind in ('math', 'image'):
        ed.open()
        before = ed.texts()
        i = before.index(atom(ed, kind)['text'])
        ed.page.locator(f'[data-tpw-atom={kind}]').click()
        s = cdp(ed)
        comp(s, 'に')
        commit(s, '日')
        ed.type('xy')
        eq(composing(ed), False)
        eq(ed.texts(), before[:i] + ['日xy'] + before[i + 1:])
        eq(ed.js('tpw.view.root.textContent').count('日xy'), 1)
        for _ in range(3):
            if ed.texts() == before:
                break
            ed.press('Mod+z')
        eq(ed.texts(), before)
        # Cancelled: only the selected atom is gone, and the caret is still
        # where it was.
        ed.page.locator(f'[data-tpw-atom={kind}]').click()
        comp(s, 'に')
        comp(s, '')
        ed.type('z')
        eq(ed.texts(), before[:i] + ['z'] + before[i + 1:])
        eq(ed.js("tpw.view.leaves.filter((r) => !r.atom && r.el.textContent !== r.text).map((r) => r.text)"), [])


@test
def composition_at_a_caret_between_blocks_lands_where_typing_does(ed):
    """A click beside a table, or a script, can leave such a caret."""
    spots = ["""root.querySelector(':scope > table')""", """root.querySelector(':scope > table').nextSibling""",
             """root.querySelector('[data-tpw-atom=image]').closest('#editor > *')"""]
    between = 0
    for spot in spots:
        got = []
        for how in ('typed', 'composed'):
            ed.open()
            ed.js(f"""(() => {{
              const root = document.getElementById('editor');
              tpw.view.focus();
              document.getSelection().collapse(root, [...root.childNodes].indexOf({spot}));
            }})()""")
            ed.page.wait_for_timeout(30)
            between += ed.js("document.getSelection().focusNode === document.getElementById('editor')")
            if how == 'typed':
                ed.type('日')
            else:
                s = cdp(ed)
                comp(s, 'に')
                commit(s, '日')
            got.append((ed.texts(), ed.sel()))
        assert '日' in ''.join(got[0][0])
        eq(got[1], got[0])
    eq(between, 6, 'the caret was between blocks each time')


def runs(ed, needle):
    """[text, marks, attrs] of each run of the block holding `needle`."""
    return ed.js("""(needle) => {
      const r = tpw.view.leaves.find((r) => r.text.includes(needle));
      let at = 0;
      return r.spans.map(([n, , marks, attrs]) => [r.text.slice(at, at += n), marks, attrs ?? {}]);
    }""", needle)


@test
def composition_over_a_formatted_word_keeps_its_format(ed):
    for block, word in (('This page', 'bold'), ('Strike', 'a link'), ('Strike', 'red text')):
        got = []
        for how in ('typed', 'composed'):
            ed.open('sample=formatting')
            r = ed.leaf(block)
            a = r['start'] + r['text'].index(word)
            ed.select(a, a + len(word))
            if how == 'typed':
                ed.type('日本')
            else:
                s = cdp(ed)
                comp(s, 'に')
                commit(s, '日本')
            ed.type('x')
            got.append(runs(ed, '日本'))
        own = [r for r in got[0] if '日本' in r[0]][0]
        assert own[1] or own[2], f'{word}: {got[0]}'
        eq(got[1], got[0], word)


@test
def composing_the_letter_after_the_caret_formats_the_new_one(ed):
    """"g" put before "group": the text alone does not say which g is new."""
    fresh(ed, 'a group')
    ed.caret('a group', 2)
    ed.press('Mod+b')
    s = cdp(ed)
    comp(s, 'g')
    commit(s, 'g')
    eq(runs(ed, 'ggroup')[1][:2], ['g', 1])
    eq(runs(ed, 'ggroup')[2][:2], ['group', 0])
    eq(ed.sel()['head'], ed.leaf('a ggroup')['start'] + 3)


@test
def committed_composition_runs_the_input_rules(ed):
    """Android keyboards commit every word through a composition, so "- "
    has to make a list there too."""
    fresh(ed, '')
    s = cdp(ed)
    comp(s, '-')
    commit(s, '- ')
    eq(ed.leaves()[0][:2], [9, ''])
    ed.type('item')
    eq(ed.leaves()[0][:2], [9, 'item'])
    fresh(ed, '')
    comp(s, '**bold*')
    commit(s, '**bold**')
    eq(ed.texts(), ['bold'])
    eq(ed.js("[...document.querySelectorAll('#editor strong')].map((e) => e.textContent)"), ['bold'])


@test
def an_untracked_edit_mid_composition_leaves_it_running(ed):
    for where in ('elsewhere', 'same block', 'attribute'):
        ed.open()
        ed.caret('Type', None)
        s = cdp(ed)
        comp(s, 'n')
        comp(s, 'ni')
        at = ed.leaf('Bullets' if where == 'elsewhere' else 'Type')['start']
        if where == 'attribute':
            ed.js("(at) => tpw.view.applyUntracked((e) => e.setBlockAttr(at, at, 'align', 'center', 0, Date.now()))", at)
        else:
            ed.js("(at) => tpw.view.applyUntracked((e) => e.applyEdit(at, at, 'HOST', 0, Date.now()))", at)
        eq(composing(ed), True, where)
        comp(s, 'nih')
        commit(s, '你好')
        eq(composing(ed), False)
        want = ('HOST' if where == 'same block' else '') + LAST + '你好'
        eq(ed.texts()[-1], want, where)
        eq(ed.js("tpw.view.leaves.at(-1).el.textContent"), want, where)
        if where == 'elsewhere':
            ed.leaf('HOSTBullets')
        ed.type('!')
        eq(ed.texts()[-1], want + '!', where)


@test
def a_document_loaded_mid_composition_takes_the_word_with_it(ed):
    ed.open()
    ed.caret('Type', None)
    s = cdp(ed)
    comp(s, 'ni')
    ed.js("tpw.view.applyUntracked((e) => e.load('new page', 0))")
    eq(composing(ed), False)
    eq(ed.js('tpw.view.root.textContent'), 'new page')


LONG = """({ n, kind = 0 }) => {
  const text = Array.from({ length: n }, (_, i) => `line ${i} short`).join('\\n');
  const peer = new tpw.editor.constructor();
  for (const ed of [tpw.editor, peer]) {
    ed.load(text, 0);
    if (kind) ed.setBlockKind(0, ed.len(), kind, 1, 0);
  }
  window.peer = peer;
  window.sc = document.getElementById('scroller');
  tpw.view.refresh();
  tpw.view.focus();
  tpw.view.setSelection(tpw.view.leaves[4].start + 4);
}"""
FRAMES = "new Promise((r) => { let k = 8; const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); })"
LINES_ON_SCREEN = """(() => {
  const box = sc.getBoundingClientRect();
  return tpw.view.leaves.filter((l) => { const b = l.el.getBoundingClientRect(); return b.bottom > box.top && b.top < box.bottom; }).length;
})()"""


@test
def scrolling_away_from_a_composition_shows_the_text_there(ed):
    ed.open()
    ed.js(LONG, {'n': 3000})
    s = cdp(ed)
    comp(s, 'ni')
    ed.js('sc.scrollTop += 4800')
    ed.js(FRAMES)
    assert composing(ed), 'the word is still being composed'
    assert ed.js(LINES_ON_SCREEN) > 5
    commit(s, 'NI')
    ed.js(FRAMES)
    eq(ed.js('tpw.editor.blocks(4, 5)[0].text'), 'lineNI 4 short')


@test
def a_peer_edit_while_the_composition_is_scrolled_away_does_not_double_the_word(ed):
    ordered = 10
    for kind, at in ((0, 0), (0, 8), (0, 200), (0, 1400), (ordered, 0), (ordered, 200)):
        ed.open()
        ed.js(LONG, {'n': 3000, 'kind': kind})
        s = cdp(ed)
        comp(s, 'ni')
        ed.js('sc.scrollTop += 4800')
        ed.js(FRAMES)
        ed.js("""(i) => {
          const pos = peer.blocks(i, i + 1)[0].pos;
          peer.applyEdit(pos, pos, 'peer\\nline ', 2, Date.now());
          const batch = peer.collabSendable().batch;
          peer.collabReceive(batch, true, new Uint32Array());
          tpw.view.applyRemote(batch, false);
        }""", at)
        ed.js(FRAMES)
        commit(s, 'NI')
        ed.js(FRAMES)
        words = ed.js("tpw.editor.blocks(0, 12).map((b) => b.text).filter((t) => /ni/i.test(t.slice(4, 8)))")
        eq([w for w in words if not w.startswith('line ')], ['lineNI 4 short'], (kind, at))


def drop_the_last_block(ed):
    ed.js("""(() => {
      const r = tpw.view.index.lastLeaf();
      const sentinel = tpw.view.index.model === 'newline' ? 0 : 1;
      tpw.editor.applyEdit(r.start - 1, r.start + r.len + sentinel, '', 2, Date.now(), -1);
      tpw.view.refresh();
    })()""")


@test
def text_composed_on_after_a_peer_takes_the_block_goes_in_at_the_caret(ed):
    """Firefox goes on composing in the nodes that were taken out."""
    fresh(ed, 'one', 'two')
    ed.caret('two', 3)
    s = cdp(ed)
    comp(s, 'ab')
    drop_the_last_block(ed)
    eq(ed.texts(), ['one'])
    comp(s, 'abc')
    commit(s, 'xyz')
    eq(ed.texts()[0][-3:], 'xyz')
    eq(ed.js("document.querySelector('#editor').textContent"), ed.texts()[0])


@test
def a_composition_outside_the_document_is_read_from_its_end(ed):
    """What Firefox sends there, so that Chrome's run covers it too."""
    fresh(ed, 'one', 'two')
    ed.caret('one', 3)
    ed.js("""(() => {
      const gone = document.createTextNode('ab');
      const range = new StaticRange({ startContainer: gone, startOffset: 0, endContainer: gone, endOffset: 2 });
      tpw.view.root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertCompositionText', data: 'xyz', isComposing: true, bubbles: true, targetRanges: [range] }));
      tpw.view.root.dispatchEvent(new CompositionEvent('compositionend', { data: 'xyz', bubbles: true }));
    })()""")
    eq(ed.texts(), ['onexyz', 'two'])
    eq(composing(ed), False)


if __name__ == '__main__':
    run()
