"""Requirement 2: beforeinput editing goes through the model."""
from harness import test, eq, run

QUOTE = "A quote line. Spellcheck, IME and find-in-page are the browser's own."
CODE = 8


def doc(ed, lines):
    """Replaces the document with `lines` ([kind, text])."""
    ed.open()
    ed.js("""(lines) => {
      const e = wg.editor;
      e.load(lines.map((l) => l[1]).join('\\n'), 0);
      const leaves = wg.view.index.rowsBetween(0, e.blockCount()).filter((r) => r.leaf);
      lines.forEach(([kind], i) => {
        if (kind) e.setBlockKind(leaves[i].start, leaves[i].start, kind, 0, 0);
      });
      wg.view.refresh();
      wg.view.focus();
      wg.view.setCaret(leaves[0].start);
    }""", lines)
    return ed


def runs(ed, n):
    """[text, marks, valued marks] runs of leaf n."""
    return ed.js("""(n) => {
      const r = wg.view.index.rowsBetween(0, wg.editor.blockCount()).filter((r) => r.leaf)[n];
      const out = [];
      let pos = 0;
      for (const [len, , marks, a] of r.spans) {
        if (pos >= r.text.length) break;
        out.push([r.text.slice(pos, pos + len), marks, a || {}]);
        pos += len;
      }
      return out;
    }""", n)


def indents(ed):
    return ed.js("wg.view.index.rowsBetween(0, wg.editor.blockCount()).filter((r) => r.leaf).map((r) => r.attrs.indent ?? null)")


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


@test
def tab_over_several_paragraphs_indents_each_and_keeps_the_text(ed):
    doc(ed, [[0, 'one'], [0, 'two'], [0, 'three'], [0, 'four']])
    a = ed.leaf('one')['start'] + 1
    b = ed.leaf('three')['start'] + 2
    ed.select(a, b)
    ed.press('Tab')
    eq(ed.texts(), ['one', 'two', 'three', 'four'], 'no text is replaced by a tab character')
    eq(indents(ed), ['1', '1', '1', None])
    eq(ed.sel(), {'anchor': a, 'head': b})
    eq(ed.js('document.activeElement.id'), 'editor')
    ed.press('Shift+Tab')
    eq(indents(ed), [None] * 4)
    eq(ed.texts(), ['one', 'two', 'three', 'four'])
    ed.press('Tab')
    eq(indents(ed), ['1', '1', '1', None])
    ed.press('Mod+z')
    eq(indents(ed), [None] * 4, 'one undo takes the indent off all three')
    eq(ed.texts(), ['one', 'two', 'three', 'four'])


@test
def tab_over_several_code_lines_prefixes_each_with_a_tab(ed):
    doc(ed, [[CODE, 'if (x) {'], [CODE, 'run();'], [0, 'after']])
    a = ed.leaf('if')['start'] + 2
    b = ed.leaf('run')['start'] + 3
    ed.select(a, b)
    ed.press('Tab')
    eq(ed.texts(), ['\tif (x) {', '\trun();', 'after'])
    eq(ed.sel(), {'anchor': a + 1, 'head': b + 2}, 'the selection moves with its text')
    eq(ed.dom_sel(), ed.sel())
    eq(ed.js("[...document.querySelectorAll('#editor pre')].map((p) => p.textContent)"), ['\tif (x) {', '\trun();'])
    ed.press('Shift+Tab')
    eq(ed.texts(), ['if (x) {', 'run();', 'after'])
    eq(ed.sel(), {'anchor': a, 'head': b})
    ed.press('Shift+Tab')
    eq(ed.texts(), ['if (x) {', 'run();', 'after'], 'with no leading tab left Shift+Tab changes nothing')
    ed.press('Tab')
    ed.press('Mod+z')
    eq(ed.texts(), ['if (x) {', 'run();', 'after'], 'one undo strips both tabs')
    eq(ed.sel(), {'anchor': a, 'head': b})
    # A selection inside one block is still replaced by a tab character.
    ed.select(a, a + 2)
    ed.press('Tab')
    eq(ed.texts()[0], 'if\tx) {')


@test
def tab_over_mixed_blocks_handles_each_kind(ed):
    doc(ed, [[0, 'para'], [CODE, 'code'], [9, 'item'], [0, 'last']])
    ed.select(ed.leaf('para')['start'] + 2, ed.leaf('last')['start'])
    ed.press('Tab')
    eq(ed.texts(), ['para', '\tcode', 'item', 'last'])
    eq(indents(ed), ['1', None, '1', None], 'the block the selection only reaches the start of stays put')
    ed.press('Mod+z')
    eq(ed.texts(), ['para', 'code', 'item', 'last'])
    eq(indents(ed), [None] * 4)


@test
def tab_with_the_selection_ending_in_a_table_cell_still_moves_between_cells(ed):
    ed.open()
    before = ed.texts()
    ed.select(ed.leaf('A quote line')['start'] + 2, ed.leaf('Role')['start'] + 2)
    ed.press('Tab')
    eq(ed.texts(), before, 'nothing is replaced or indented')
    r = ed.leaf('Notes')
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + r['len']})


@test
def literal_asterisks_survive_typing(ed):
    literal = ['5 * 3 * 2 = 30', 'call f(*args, **kwargs) and g(*a)', '4* hotel, 5* service', 'x**2 + y**2']
    doc(ed, [[0, '']])
    for i, text in enumerate(literal):
        if i:
            ed.press('Enter')
        ed.type(text)
    eq(ed.texts(), literal)
    eq(ed.js("document.querySelectorAll('#editor em, #editor strong').length"), 0)


@test
def emphasis_rule_keeps_inner_marks_and_stays_out_of_inline_code(ed):
    doc(ed, [[0, '']])
    ed.type('a **b *c* d** e')
    eq(runs(ed, 0), [['a ', 0, {}], ['b ', 1, {}], ['c', 3, {}], [' d', 1, {}], [' e', 0, {}]],
       'bold completed around an italic word keeps the italic')
    ed.press('Enter')
    ed.type('see `code`')
    eq(runs(ed, 1), [['see ', 0, {}], ['code', 8, {}]])
    ed.select(ed.leaf('see')['start'] + 6, ed.leaf('see')['start'] + 6)
    ed.type('**x** *y*')
    eq(ed.texts()[1], 'see co**x** *y*de', 'asterisks typed inside inline code are content')
    eq(runs(ed, 1), [['see ', 0, {}], ['co**x** *y*de', 8, {}]])


if __name__ == '__main__':
    run()
