"""Requirement 3: IME composition runs natively and is read back after."""
from harness import test, eq, run


def cdp(ed):
    return ed.page.context.new_cdp_session(ed.page)


@test
def ime_composition_commits_through_model(ed):
    ed.open()
    ed.caret('Bullets', 6)
    s = cdp(ed)
    el_before = ed.js("(() => { window.__li = document.querySelector('#editor ul > li'); return true; })()")
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    s.send('Input.imeSetComposition', {'text': 'にほ', 'selectionStart': 2, 'selectionEnd': 2})
    mid = ed.js("""(() => ({
      composing: !!wg.view.composing,
      model: wg.view.leaves.find((r) => r.text.startsWith('Bullet')).text,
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
      const t = wg.view.leaves.find((r) => r.text.startsWith('Numbered'));
      wg.editor.applyEdit(t.start, t.start, 'R ', 2, Date.now(), -1);
      wg.view.refresh();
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
    ed.page.wait_for_function("wg.view.leaves.some((r) => r.text.includes('GROUP'))", timeout=2000)
    eq(ed.leaf('Bullets')['text'], 'Bullets GROUP into one list')
    # The edit is undoable like any other.
    ed.press('Mod+z')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list')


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
    ed.page.wait_for_function("wg.view.leaves.some((r) => r.text.startsWith('Hi '))", timeout=2000)
    eq(ed.leaf('Hi ')['text'], 'Hi Bullets group into one list')
    eq(ed.js("document.querySelectorAll('#editor font').length"), 0)


if __name__ == '__main__':
    run()
