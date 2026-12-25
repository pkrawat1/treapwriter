"""Requirement 2: beforeinput editing goes through the model."""
import sys

from harness import test, eq, run, MOD, FIREFOX

SMILE = '\U0001F600'

CODE = 8
MAC = sys.platform == 'darwin'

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


def fresh(ed, lines, table_after=None):
    """Replaces the document with `lines` ([kind, text, attrs]); `table_after`
    puts a 2x2 table a1 b1 / a2 b2 after that line."""
    ed.open()
    ed.js("""async ({ lines, after }) => {
      const e = wg.editor;
      const v = wg.view;
      const { insertTableAt, insertText } = await import('./src/dom/commands.js');
      const { SAMPLE_IMAGE_LINE } = await import('./src/plugins/image-widget.js');
      const ctx = { editor: e, index: v.index, author: 0, now: () => 0 };
      const leaves = () => v.index.rowsBetween(0, e.blockCount()).filter((r) => r.leaf);
      e.load(lines.map((l) => (l[1] === 'IMAGE' ? SAMPLE_IMAGE_LINE : l[1])).join('\\n'), 0);
      lines.forEach(([kind, , attrs], i) => {
        const at = leaves()[i].start;
        if (kind) e.setBlockKind(at, at, kind, 0, 0);
        for (const [k, val] of Object.entries(attrs || {})) e.setBlockAttr(at, at, k, val, 0, 0);
      });
      if (after !== null) {
        const l = leaves()[after];
        insertTableAt(ctx, l.start + l.len, 2, 2);
        ['a1', 'b1', 'a2', 'b2'].forEach((t, i) => {
          const at = leaves()[after + 1 + i].start;
          insertText(ctx, at, at, t);
        });
      }
      v.refresh();
      v.focus();
      v.setCaret(leaves()[0].start);
    }""", {'lines': [[l[0], l[1], l[2] if len(l) > 2 else {}] for l in lines], 'after': table_after})
    return ed


def doc_state(ed):
    """Every entry with its attributes and formatting: what undo must restore."""
    return ed.js("""wg.view.index.rowsBetween(0, wg.editor.blockCount())
      .map((r) => [r.kind, r.depth, r.text, r.attrs, r.spans])""")


def short(ed):
    """Leaf texts with the image's source cut down."""
    return ['IMAGE' if t.startswith('![') else t for t in ed.texts()]


def undoes(ed, before, presses=1):
    for _ in range(presses):
        ed.press('Mod+z')
    eq(doc_state(ed), before, 'undo restores the document')


def click_select(ed, a, a_off, b, b_off):
    """Selects with a click and a Shift+click at two text positions."""
    def click(text, off, **kw):
        x, y = ed.js("""([text, off]) => {
          const r = wg.view.leaves.find((x) => x.text.startsWith(text));
          const p = wg.view.posToDom(r.start + off);
          const range = document.createRange();
          range.setStart(p.node, p.offset);
          range.collapse(true);
          const b = range.getClientRects()[0];
          return [b.x, b.y + b.height / 2];
        }""", [text, off])
        ed.page.mouse.click(x, y, **kw)

    click(a, a_off)
    ed.kb.down('Shift')
    click(b, b_off)
    ed.kb.up('Shift')


@test
def editing_across_an_image_edge_keeps_the_image(ed):
    fresh(ed, [[0, 'top'], [0, 'IMAGE'], [2, 'after'], [0, '$$x^2$$'], [0, 'end']])
    before = doc_state(ed)
    img = ed.leaf('![')
    after = ed.leaf('after')
    # From just right of the image into the next paragraph, by keyboard.
    ed.select(img['start'] + img['len'], img['start'] + img['len'])
    for _ in range(3):
        ed.press('Shift+ArrowRight')
    eq(ed.sel(), {'anchor': img['start'] + img['len'], 'head': after['start'] + 2})
    ed.press('Backspace')
    eq(short(ed), ['top', 'IMAGE', 'ter', '$$x^2$$', 'end'])
    eq(ed.leaf('ter')['kind'], 2)
    eq(ed.js("document.querySelectorAll('#editor img.wg-image').length"), 1, 'the image still renders')
    eq(ed.sel()['head'], ed.leaf('ter')['start'])
    undoes(ed, before)
    ed.select(img['start'] + img['len'], after['start'] + 2)
    ed.type('XY')
    eq(short(ed), ['top', 'IMAGE', 'XYter', '$$x^2$$', 'end'])
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(doc_state(ed), before)
    # From a paragraph up to a formula's edge, then from a formula to an image.
    f = ed.leaf('$$')
    ed.select(after['start'] + 2, f['start'])
    ed.type('Z')
    eq(short(ed), ['top', 'IMAGE', 'afZ', '$$x^2$$', 'end'])
    fresh(ed, [[0, 'top'], [0, '$$x^2$$'], [0, 'mid'], [0, 'IMAGE'], [0, 'end']])
    before = doc_state(ed)
    f = ed.leaf('$$')
    ed.select(f['start'] + f['len'], ed.leaf('![')['start'])
    ed.type('T')
    eq(short(ed), ['top', '$$x^2$$', 'T', 'IMAGE', 'end'])
    undoes(ed, before)
    ed.press('Backspace')
    eq(short(ed), ['top', '$$x^2$$', 'IMAGE', 'end'])
    undoes(ed, before)


@test
def enter_with_an_image_selected_keeps_it(ed):
    fresh(ed, [[0, 'top'], [0, 'IMAGE'], [0, 'end']])
    before = doc_state(ed)
    ed.page.click('#editor img.wg-image')
    ed.press('Enter')
    eq(short(ed), ['top', 'IMAGE', '', 'end'])
    ed.type('caption')
    eq(short(ed), ['top', 'IMAGE', 'caption', 'end'])
    undoes(ed, before, 2)


@test
def enter_in_code_keeps_blank_lines(ed):
    fresh(ed, [[CODE, ''], [0, 'end']])
    ed.type('a')
    ed.press('Enter')
    ed.press('Enter')
    ed.type('b')
    eq([r[:2] for r in ed.leaves()], [[CODE, 'a'], [CODE, ''], [CODE, 'b'], [0, 'end']])
    # On the blank line between the two: one more blank line.
    ed.press('ArrowUp')
    before = doc_state(ed)
    ed.press('Enter')
    eq([r[:2] for r in ed.leaves()], [[CODE, 'a'], [CODE, ''], [CODE, ''], [CODE, 'b'], [0, 'end']])
    undoes(ed, before)
    # A second blank line at the end leaves the code, without the blanks.
    ed.caret('b', 1)
    for _ in range(3):
        ed.press('Enter')
    eq([r[:2] for r in ed.leaves()], [[CODE, 'a'], [CODE, ''], [CODE, 'b'], [0, ''], [0, 'end']])
    ed.type('text')
    eq(ed.leaf('text')['kind'], 0)


@test
def mod_enter_leaves_code_from_anywhere(ed):
    fresh(ed, [[CODE, 'one'], [CODE, 'two'], [0, 'end']])
    ed.caret('one', 1)
    ed.press('Mod+Enter')
    ed.type('text')
    eq([r[:2] for r in ed.leaves()], [[CODE, 'one'], [CODE, 'two'], [0, 'text'], [0, 'end']])


def cut(ed):
    """Cuts with the keyboard and returns the text the page put on the clipboard."""
    ed.js("document.addEventListener('cut', (e) => { window.cutText = e.clipboardData.getData('text/plain'); }, { once: true })")
    ed.press('Mod+x')
    return ed.js('window.cutText')


@test
def selection_out_of_a_table_deletes_all_of_it(ed):
    lines = [[0, 'top'], [0, 'below one'], [0, 'below two']]
    fresh(ed, lines, 0)
    before = doc_state(ed)
    click_select(ed, 'b1', 1, 'below two', 6)
    eq(ed.sel(), {'anchor': ed.leaf('b1')['start'] + 1, 'head': ed.leaf('below two')['start'] + 6})
    ed.press('Backspace')
    eq(ed.texts(), ['top', 'a1', 'b', '', '', 'two'])
    undoes(ed, before)
    ed.type('Xyz')
    eq(ed.texts(), ['top', 'a1', 'bXyz', '', '', 'two'])
    undoes(ed, before, 2)
    text = cut(ed)
    assert text.endswith('below one\nbelow '), text
    eq(ed.texts(), ['top', 'a1', 'b', '', '', 'two'])
    undoes(ed, before)
    eq(ed.js("document.querySelectorAll('#editor table td').length"), 4)


@test
def selection_into_a_table_deletes_all_of_it(ed):
    fresh(ed, [[0, 'first'], [0, 'top'], [0, 'below']], 1)
    before = doc_state(ed)
    click_select(ed, 'first', 2, 'a2', 1)
    ed.type('Xyz')
    eq(ed.texts(), ['fiXyz', '', '', '2', 'b2', '', 'below'])
    undoes(ed, before, 2)
    text = cut(ed)
    assert text.startswith('rst\ntop\n'), text
    eq(ed.texts(), ['fi', '', '', '2', 'b2', '', 'below'])
    undoes(ed, before)


@test
def removing_a_blank_line_keeps_the_style_below(ed):
    centred = {'align': 'center'}
    lines = [[0, 'top'], [0, ''], [1, 'Title', centred], [0, ''], [9, 'item'], [0, 'one'], [1, 'Next', centred]]

    def block(text):
        n = ed.texts().index(text)
        rows = [r for r in doc_state(ed) if r[2] == text]
        return [n, rows[0][0], rows[0][3]]

    fresh(ed, lines)
    before = doc_state(ed)
    ed.caret('Title', 0)
    ed.press('Backspace')
    eq(block('Title'), [1, 1, centred])
    eq(ed.js("getComputedStyle(document.querySelector('#editor h1')).textAlign"), 'center')
    undoes(ed, before)
    ed.caret('top', None)
    ed.press('ArrowRight')
    ed.press('Delete')
    eq(block('Title'), [1, 1, centred])
    undoes(ed, before)
    ed.caret('Title', None)
    ed.press('ArrowRight')
    ed.press('Delete')
    eq(block('item'), [3, 9, {}])
    undoes(ed, before)
    ed.caret('one', 0)
    ed.press('Shift+ArrowDown')
    eq(ed.sel(), {'anchor': ed.leaf('one')['start'], 'head': ed.leaf('Next')['start']})
    ed.press('Backspace')
    eq(block('Next'), [5, 1, centred])
    eq(ed.sel()['head'], ed.leaf('Next')['start'])
    undoes(ed, before)


@test
def ctrl_k_deletes_to_the_end_of_the_line(ed):
    if not MAC:
        return 'macOS only'
    fresh(ed, [[0, 'one two three'], [0, 'next']])
    before = doc_state(ed)
    ed.caret('one', 3)
    ed.press('Control+k')
    eq(ed.texts(), ['one', 'next'])
    undoes(ed, before)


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


@test
def backspace_right_after_an_autoformat_brings_back_what_was_typed(ed):
    cases = [('- ', 9, ''), ('1. ', 10, ''), ('# ', 1, ''), ('**b**', 0, 'b'), ('[x] ', 14, ''), (f'**{SMILE}**', 0, SMILE)]
    for typed, kind, text in cases:
        fresh(ed, [[0, 'top'], [0, '']])
        ed.caret('', 0, nth=1)
        ed.type(typed)
        eq(ed.leaves()[1][:2], [kind, text], typed)
        ed.press('Backspace')
        eq(ed.texts(), ['top', typed], 'the typed characters are back')
        if ed.backend == 'wasm':  # the mock has no kinds in its undo history
            eq(ed.leaves()[1][0], 0)
        r = ed.leaf(typed)
        eq(ed.sel(), {'anchor': r['start'] + r['len'], 'head': r['start'] + r['len']})
        eq(ed.dom_sel(), ed.sel())
        ed.type('z')
        ed.press('Backspace')
        ed.press('Backspace')
        eq(ed.texts(), ['top', typed[:-1]], 'and the next Backspace is a plain one')


@test
def anything_after_an_autoformat_makes_backspace_plain(ed):
    fresh(ed, [[0, 'top'], [0, '']])

    def bold():
        ed.js("""(() => {
          const r = wg.view.leaves[1];
          wg.editor.applyEdit(r.start, r.start + r.len, '', 1, 0);
          wg.view.refresh();
          wg.view.setCaret(wg.view.leaves[1].start);
        })()""")
        ed.type('**b**')
        eq(ed.texts(), ['top', 'b'])
    bold()
    ed.type('x')
    ed.press('Backspace')
    eq(ed.texts(), ['top', 'b'])
    ed.press('Backspace')
    eq(ed.texts(), ['top', ''], 'typing')
    bold()
    ed.press('ArrowLeft')
    ed.page.wait_for_timeout(30)
    ed.press('ArrowRight')
    ed.page.wait_for_timeout(30)
    ed.press('Backspace')
    eq(ed.texts(), ['top', ''], 'moving the caret away and back')
    bold()
    ed.press('Mod+i')
    ed.press('Backspace')
    eq(ed.texts(), ['top', ''], 'picking a format')
    bold()
    ed.press('Shift+ArrowLeft')
    ed.press('Backspace')
    eq(ed.texts(), ['top', ''], 'selecting')
    bold()
    ed.press('Delete')
    ed.press('Mod+Backspace' if MOD == 'Meta' else 'Control+Backspace')
    eq(ed.texts(), ['top', ''], 'deleting a line or word')


def target_input(ed, text, off, kind, data, a, b):
    """A beforeinput of `kind` whose target range is [a, b) of the line starting
    with `text`, sent with the caret `off` into that line."""
    ed.caret(text, off)
    return ed.js("""(q) => {
      const row = wg.view.leaves.find((r) => r.text.startsWith(q.text));
      const t = row.el.firstChild;
      const range = new StaticRange({ startContainer: t, startOffset: q.a, endContainer: t, endOffset: q.b });
      const ev = new InputEvent('beforeinput', { inputType: q.kind, data: q.data, targetRanges: [range], bubbles: true, cancelable: true });
      row.el.dispatchEvent(ev);
      return ev.defaultPrevented;
    }""", {'text': text, 'kind': kind, 'data': data, 'a': a, 'b': b})


@test
def typed_text_that_names_more_than_the_caret_replaces_all_it_names(ed):
    """Two spaces that an Apple system turns into a full stop arrive as
    ". " typed over the first space, with the caret behind that space."""
    doc(ed, [[0, 'One two'], [0, 'last']])
    start = ed.leaf('One')['start']
    eq(target_input(ed, 'One', 4, 'insertText', '. ', 3, 4), True)
    eq(ed.texts(), ['One. two', 'last'])
    eq(ed.sel(), {'anchor': start + 5, 'head': start + 5})
    ed.press('Mod+z')
    eq(ed.texts(), ['One two', 'last'], 'one step to undo')


@test
def ctrl_t_swaps_the_two_letters_at_the_caret(ed):
    doc(ed, [[0, 'Hlelo'], [0, 'last']])
    start = ed.leaf('Hlelo')['start']
    eq(target_input(ed, 'Hlelo', 2, 'insertTranspose', 'el', 1, 3), True)
    eq(ed.texts(), ['Hello', 'last'])
    eq(ed.sel(), {'anchor': start + 3, 'head': start + 3}, 'the caret is behind the pair, as in every Mac text field')
    # Firefox has no such command, and the driver for it sends no Mac key bindings.
    if MAC and not FIREFOX:
        ed.caret('Hello', 2)
        ed.press('Control+t')
        eq(ed.texts(), ['Hlelo', 'last'], 'the key itself, in Chrome')
        eq(ed.sel()['head'], start + 3)


@test
def ctrl_y_brings_back_only_what_was_taken_in_one_go(ed):
    """Deletes add up while nothing else happens between them, backward ones
    in front. Anything typed in between starts over, also when the caret is
    back where it was."""
    if not MAC or FIREFOX:
        return
    doc(ed, [[0, 'aaa bbb'], [0, 'last']])
    ed.caret('aaa', 4)
    ed.press('Control+k')
    ed.type('zz')
    ed.press('ArrowLeft')
    ed.press('ArrowLeft')
    ed.press('Control+k')
    eq(ed.texts(), ['aaa ', 'last'])
    ed.caret('last', 0)
    ed.press('Control+y')
    eq(ed.texts(), ['aaa ', 'zzlast'], 'not what was taken before the typing')
    doc(ed, [[0, 'one two three'], [0, 'last']])
    ed.caret('one', None)
    ed.press('Alt+Backspace')
    ed.press('Alt+Backspace')
    eq(ed.texts(), ['one ', 'last'])
    ed.caret('last', 0)
    ed.press('Control+y')
    eq(ed.texts(), ['one ', 'two threelast'], 'two words taken one after the other')


@test
def typing_over_lines_selected_to_a_lines_end_leaves_the_line_below_alone(ed):
    """For a selection that ends where a line ends, Firefox names a range that
    runs on to the gap before the next line. The typed text still replaces
    what is selected and no more."""
    doc(ed, [[0, 'one'], [0, 'two'], [0, 'three']])
    ed.select(ed.leaf('one')['start'] + 2, ed.leaf('two')['start'] + 3)
    ed.type('c')
    eq(ed.texts(), ['onc', 'three'])
    ed.press('Mod+z')
    eq(ed.texts(), ['one', 'two', 'three'])
    # The same named range in every browser.
    ed.select(ed.leaf('one')['start'] + 2, ed.leaf('two')['start'] + 3)
    eq(ed.js("""(() => {
      const [one, , three] = wg.view.leaves;
      const root = three.el.parentNode;
      const range = new StaticRange({ startContainer: one.el.firstChild, startOffset: 2, endContainer: root, endOffset: [...root.childNodes].indexOf(three.el) });
      const ev = new InputEvent('beforeinput', { inputType: 'insertText', data: 'c', targetRanges: [range], bubbles: true, cancelable: true });
      one.el.dispatchEvent(ev);
      return ev.defaultPrevented;
    })()"""), True)
    eq(ed.texts(), ['onc', 'three'])


@test
def ctrl_y_brings_back_what_ctrl_k_took(ed):
    """The browser keeps what Ctrl+K deletes for Ctrl+Y only when it does the
    deleting itself, so the view has to keep it."""
    if not MAC or FIREFOX:
        return
    doc(ed, [[0, 'Hello world'], [0, 'second'], [0, 'last']])
    ed.caret('Hello', 5)
    ed.press('Control+k')
    eq(ed.texts(), ['Hello', 'second', 'last'])
    ed.caret('last', 0)
    ed.press('Control+y')
    eq(ed.texts(), ['Hello', 'second', ' worldlast'])
    eq(ed.sel()['head'], ed.leaf(' worldlast')['start'] + 6)
    # Twice in a row takes the line and then its end, and both come back.
    ed.caret('second', 0)
    ed.press('Control+k')
    ed.press('Control+k')
    eq(ed.texts(), ['Hello', ' worldlast'])
    ed.caret('Hello', 0)
    ed.press('Control+y')
    eq(ed.texts(), ['second', 'Hello', ' worldlast'])
    # A word taken with Alt+Backspace comes back as well, and typing in
    # between does not add to it.
    ed.caret('Hello', None)
    ed.press('Alt+Backspace')
    ed.type('Bye ')
    ed.press('Control+y')
    eq(ed.texts(), ['second', 'Bye Hello', ' worldlast'])


@test
def backspace_takes_a_joined_emoji_whole_and_a_vowel_sign_alone(ed):
    ed.open()
    end = ed.leaf('Type any')
    n = end['len']
    for text, left in [('\U0001F469\u200d\U0001F469\u200d\U0001F467', ''), ('1\ufe0f\u20e3', ''), ('\u0928\u093f', '\u0928')]:
        ed.js("""([p, text]) => {
          const l = wg.view.index.lastLeaf();
          wg.editor.applyEdit(p, l.start + l.len, text, 1, 0, 0);
          wg.view.refresh();
          wg.view.setCaret(p + text.length);
        }""", [end['start'] + n, text])
        ed.press('Backspace')
        eq(ed.texts()[-1][n:], left, ascii(text))


if __name__ == '__main__':
    run()
