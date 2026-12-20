"""Requirement 2: beforeinput editing goes through the model."""
from harness import test, eq, run

QUOTE = "A quote line. Spellcheck, IME and find-in-page are the browser's own."


@test
def typing_inserts_text(ed):
    ed.open()
    ed.caret('Bullets', 6)
    ed.type('XY')
    eq(ed.leaf('BulletXY')['text'], 'BulletXYs group into one list')
    eq(ed.sel()['head'], ed.leaf('BulletXY')['start'] + 8)
    eq(ed.dom_sel()['head'], ed.sel()['head'], 'DOM caret follows the model')
    eq(ed.js("document.querySelector('#editor ul > li').textContent"), 'BulletXYs group into one list')


@test
def replacement_text(ed):
    """insertReplacementText (spellcheck) replaces the word in its target range."""
    ed.open()
    r = ed.leaf('Bullets')
    ed.caret('Bullets', 2)
    ed.js("""(a) => {
      const li = document.querySelector('#editor ul > li');
      const text = li.firstChild;
      const range = new StaticRange({ startContainer: text, startOffset: 0, endContainer: text, endOffset: 7 });
      const ev = new InputEvent('beforeinput', { inputType: 'insertReplacementText', data: 'Points', targetRanges: [range], bubbles: true, cancelable: true });
      li.dispatchEvent(ev);
      return ev.defaultPrevented;
    }""", {})
    eq(ed.leaf('Points')['text'], 'Points group into one list')
    eq(ed.sel()['head'], r['start'] + 6)


@test
def enter_splits_and_keeps_kind(ed):
    ed.open()
    ed.caret('Bullets', 6)
    ed.press('Enter')
    a = ed.leaf('Bullet')
    b = ed.leaf('s group')
    eq(a['text'], 'Bullet')
    eq(b['start'], ed.sel()['head'], 'caret at the start of the new block')
    eq(a['kind'], 9)
    eq(b['kind'], 9, 'the new block takes the caret block kind (bullet)')
    eq(ed.js("document.querySelectorAll('#editor ul > li').length"), 3)
    ed.caret('Wordgard', None)
    ed.press('Enter')
    ed.type('after title')
    eq(ed.leaf('after title')['kind'], 0, 'Enter at the end of a heading starts a paragraph')


@test
def enter_on_empty_list_item_leaves_list(ed):
    ed.open()
    ed.caret('Enter continues', None)
    ed.press('Enter')
    ed.press('Enter')
    ed.type('plain')
    eq(ed.leaf('plain')['kind'], 0)


@test
def shift_enter_soft_break(ed):
    ed.open()
    ed.caret('Bullets', 6)
    n = len(ed.leaves())
    ed.press('Shift+Enter')
    ed.type('Z')
    eq(len(ed.leaves()), n, 'no new block')
    eq(ed.leaf('Bullet')['text'], 'Bullet\u2028Zs group into one list')
    li = ed.js("document.querySelector('#editor ul > li').innerText")
    eq(li, 'Bullet\nZs group into one list')
    h = ed.js("document.querySelector('#editor ul > li').getBoundingClientRect().height")
    h2 = ed.js("document.querySelectorAll('#editor ul > li')[1].getBoundingClientRect().height")
    assert h > h2 * 1.6, f'the soft break renders as a line break ({h} vs {h2})'


@test
def backspace_and_delete(ed):
    ed.open()
    ed.caret('Bullets', 7)
    ed.press('Backspace')
    eq(ed.leaf('Bullet')['text'], 'Bullet group into one list')
    ed.press('Delete')
    eq(ed.leaf('Bullet')['text'], 'Bulletgroup into one list')
    # Backspace at the start of a list item lifts it out of the list.
    ed.caret('Enter continues', 0)
    ed.press('Backspace')
    eq(ed.leaf('Enter continues')['kind'], 0)
    # A second Backspace joins it into the previous block.
    ed.press('Backspace')
    eq(ed.leaf('Bullet')['text'], 'Bulletgroup into one listEnter continues the list, Enter on an empty item leaves it')
    eq(ed.sel()['head'], ed.leaf('Bullet')['start'] + len('Bulletgroup into one list'))
    # Delete at the end of a block joins the next one into it.
    ed.caret('Numbered', None)
    ed.press('Delete')
    eq(ed.leaf('Numbered')['text'], 'Numbered items count themselvesBackspace at the start of an item lifts it out')


@test
def word_and_line_deletes(ed):
    ed.open()
    ed.caret('Bullets', None)
    ed.press('Alt+Backspace' if ed.js("navigator.platform").startswith('Mac') else 'Control+Backspace')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one ')
    ed.caret('Bullets', 0)
    ed.press('Alt+Delete' if ed.js("navigator.platform").startswith('Mac') else 'Control+Delete')
    eq(ed.leaf(' group')['text'], ' group into one ')
    if ed.js("navigator.platform").startswith('Mac'):
        ed.caret(' group', None)
        ed.press('Meta+Backspace')
        eq(ed.leaves()[3][1], '', 'Cmd+Backspace deletes to the line start')


@test
def selection_replace(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 7)
    ed.type('Dots')
    eq(ed.leaf('Dots')['text'], 'Dots group into one list')
    # A selection across blocks joins them.
    a = ed.leaf('Dots')
    b = ed.leaf('Enter continues')
    ed.select(a['start'] + 4, b['start'] + 5)
    ed.type('!')
    eq(ed.leaf('Dots')['text'], 'Dots! continues the list, Enter on an empty item leaves it')
    ed.check_no_errors()


@test
def paste_plain_and_html(ed):
    ed.open()
    ed.caret('Bullets', 0)
    ed.js("""() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'one\\ntwo ');
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    texts = ed.texts()
    i = texts.index('one')
    eq(texts[i + 1], 'two Bullets group into one list')
    eq(ed.sel()['head'], ed.leaf('two ')['start'] + 4)
    ed.caret('Numbered', 0)
    ed.js("""() => {
      const dt = new DataTransfer();
      dt.setData('text/html', '<h3>Pasted <strong>head</strong></h3><p>body <em>text</em></p>');
      dt.setData('text/plain', 'Pasted head\\nbody text');
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    h = ed.leaf('Pasted head')
    eq(h['kind'], 3, 'heading kind survives the paste')
    eq(ed.js("[...document.querySelectorAll('#editor h3 strong')].map((e) => e.textContent)"), ['head'])
    eq(ed.leaf('body text')['text'], 'body textNumbered items count themselves')
    eq(ed.js("[...document.querySelectorAll('#editor em')].map((e) => e.textContent)").count('text'), 1)


@test
def copy_and_cut(ed):
    ed.open()
    a = ed.leaf('This page')
    at = a['text'].index('bold')
    ed.select(a['start'] + at, a['start'] + at + 4)
    data = ed.js("""() => {
      const dt = new DataTransfer();
      const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
      document.getElementById('editor').dispatchEvent(ev);
      return { html: dt.getData('text/html'), text: dt.getData('text/plain'), prevented: ev.defaultPrevented };
    }""")
    eq(data['text'], 'bold')
    assert '<strong>bold</strong>' in data['html'] or '<b>bold</b>' in data['html'], data['html']
    b = ed.leaf('Bullets')
    ed.select(b['start'], b['start'] + 8)
    data = ed.js("""() => {
      const dt = new DataTransfer();
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('cut', { clipboardData: dt, bubbles: true, cancelable: true }));
      return dt.getData('text/plain');
    }""")
    eq(data, 'Bullets ')
    eq(ed.leaf('group')['text'], 'group into one list')


@test
def undo_redo_keys(ed):
    ed.open()
    original = ed.texts()
    ed.caret('Bullets', 6)
    ed.type('abc')
    ed.press('Enter')
    ed.type('d')
    ed.press('Mod+z')
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(ed.texts(), original)
    eq(ed.sel()['head'], ed.leaf('Bullets')['start'] + 6, 'undo puts the caret back where typing started')
    ed.press('Mod+Shift+z')
    eq(ed.leaf('Bulletabc')['text'], 'Bulletabcs group into one list')
    eq(ed.sel()['head'], ed.leaf('Bulletabc')['start'] + 9, 'redo puts the caret after the redone typing')
    ed.press('Mod+Shift+z')
    ed.press('Mod+y')
    eq(ed.leaf('d')['text'], 'ds group into one list')
    # historyUndo from the browser (Edit menu, context menu) undoes too.
    ed.js("""() => document.getElementById('editor').dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true }))""")
    eq(ed.leaf('s group')['text'], 's group into one list')


@test
def mod_y_redoes(ed):
    ed.open()
    ed.caret('Bullets', 0)
    ed.type('Q')
    ed.press('Mod+z')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list')
    ed.press('Mod+y')
    eq(ed.leaf('QBullets')['text'], 'QBullets group into one list')


@test
def mark_shortcuts(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 7)
    ed.press('Mod+b')
    eq(ed.js("[...document.querySelectorAll('#editor ul strong')].map((e) => e.textContent)"), ['Bullets'])
    ed.press('Mod+i')
    eq(ed.js("[...document.querySelectorAll('#editor ul em')].map((e) => e.textContent)"), ['Bullets'])
    ed.press('Mod+u')
    eq(ed.js("[...document.querySelectorAll('#editor ul u')].map((e) => e.textContent)"), ['Bullets'])
    ed.press('Mod+b')
    eq(ed.js("document.querySelectorAll('#editor ul strong').length"), 0)
    # On a caret the mark applies to what is typed next.
    ed.caret('Numbered', None)
    ed.press('Mod+b')
    ed.type('!!')
    eq(ed.js("[...document.querySelectorAll('#editor ol strong')].map((e) => e.textContent)"), ['!!'])


@test
def markdown_input_rules(ed):
    """The plugin input rules (block and mark shortcuts) run on typed text."""
    ed.open()
    ed.caret('Numbered', None)
    ed.press('Enter')
    ed.press('Enter')
    ed.type('## Sub')
    eq(ed.leaf('Sub')['kind'], 2)
    eq(ed.js("[...document.querySelectorAll('#editor h2')].map((e) => e.textContent)"), ['Lists', 'Sub'])
    ed.press('Enter')
    ed.type('a **b** c')
    eq(ed.leaf('a b')['text'], 'a b c')
    eq(ed.js("[...document.querySelectorAll('#editor strong')].map((e) => e.textContent)"), ['bold', 'b'])
    ed.press('Mod+z')
    ed.press('Mod+z')
    assert ed.leaf('a ')['text'] in ('a **b**', 'a **b** c'), ed.leaf('a ')['text']


if __name__ == '__main__':
    run()
