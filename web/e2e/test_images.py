"""Images and dragging: the toolbar item, the popover and corner handle of a
selected image, uploads, the plugin hooks for paste and drop, and moving text
and images with the mouse."""
import base64
import re
import struct
import sys
import zlib

from harness import test, eq, run, MOD
from test_clipboard import PASTE, COPY, MAKE_FILE, PIXEL
from test_collab import open_collab, place, texts as texts_of, wait_converged
from test_composition import cdp, comp, commit, composing

COPY_KEY = 'Alt' if MOD == 'Meta' else 'Control'


def png(w, h):
    def chunk(kind, data):
        body = kind + data
        return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body))
    rows = (b'\0' + b'\x5b\x9d\xd9' * w) * h
    head = struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)
    return base64.b64encode(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', head) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b'')).decode()


BLUE = png(400, 200)
IMG = f'data:image/png;base64,{BLUE}'

LOAD = """(a) => {
  const e = tpw.editor;
  e.load(a.lines.join('\\n'), 0);
  tpw.view.refresh();
  tpw.view.focus();
  return e.blockCount();
}"""


def load(ed, *lines, query=''):
    """A page whose whole document is `lines`."""
    ed.open(query)
    ed.js(LOAD, {'lines': list(lines)})
    ed.page.wait_for_function("[...document.querySelectorAll('#editor img')].every((i) => i.complete)")


def image(alt='pic', src=IMG, width=None):
    return f'![{alt}]({src}{f" ={width}" if width else ""})'


def text_point(ed, text, off):
    """The window point of the caret `off` units into the leaf starting with `text`."""
    r = ed.leaf(text)
    return ed.js("""(pos) => {
      const v = tpw.view;
      const leaf = v._leafRowAt(pos);
      const r = v._caretRect(leaf, pos);
      return [r.left, (r.top + r.bottom) / 2];
    }""", r['start'] + off)


def box(ed, sel):
    return ed.js("(s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; }", sel)


def middle(ed, sel):
    x, y, w, h = box(ed, sel)
    return [x + w / 2, y + h / 2]


def drag(ed, a, b, copy=False, before_drop=None):
    m = ed.page.mouse
    m.move(*a)
    m.down()
    # Chrome on macOS drags selected text only once the button was held for
    # 150 ms; a faster move starts a new selection.
    ed.page.wait_for_timeout(200)
    m.move(a[0] + 6, a[1] + 1, steps=3)
    if copy:
        ed.kb.down(COPY_KEY)
    m.move(*b, steps=6)
    m.move(*b)
    if before_drop:
        before_drop()
    m.up()
    if copy:
        ed.kb.up(COPY_KEY)


def select_word(ed, text, word):
    r = ed.leaf(text)
    at = len(r['text'][:r['text'].index(word)].encode('utf-16-le')) // 2
    n = len(word.encode('utf-16-le')) // 2
    ed.select(r['start'] + at, r['start'] + at + n)
    x0, y = text_point(ed, text, at)
    x1, _ = text_point(ed, text, at + n)
    return [(x0 + x1) / 2, y]


@test
def dragging_a_word_moves_it(ed):
    load(ed, 'hello world', 'next paragraph')
    a = select_word(ed, 'hello', 'world')
    picked = ed.sel()
    shown = []
    drag(ed, a, text_point(ed, 'next', 5), before_drop=lambda: shown.append(ed.js("!document.querySelector('.tpw-drop-cursor').hidden")))
    eq(ed.texts(), ['hello ', 'next worldparagraph'])
    eq(shown, [True], 'a line shows where it goes')
    eq(ed.js("document.querySelector('.tpw-drop-cursor').hidden"), True)
    eq(ed.js("document.getSelection().toString()"), 'world', 'what was dropped is selected')
    ed.press('Mod+z')
    eq(ed.texts(), ['hello world', 'next paragraph'], 'one undo')
    eq(ed.sel(), picked)


@test
def an_image_moves_as_an_image(ed):
    load(ed, 'above', image(), 'middle', 'below')
    drag(ed, middle(ed, '#editor img'), [text_point(ed, 'below', 2)[0], text_point(ed, 'below', 2)[1] + 8])
    eq([t[:6] for t in ed.texts()], ['above', 'middle', 'below', '![pic]'])
    eq(ed.js("document.querySelectorAll('#editor img.tpw-atom-selected').length"), 1)
    ed.press('Mod+z')
    eq([t[:6] for t in ed.texts()], ['above', '![pic]', 'middle', 'below'])


@test
def clicking_an_image_still_selects_it(ed):
    load(ed, 'above', image(), 'below')
    ed.page.mouse.click(*middle(ed, '#editor img'))
    r = ed.leaf('![pic]')
    ed.page.wait_for_timeout(100)
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + r['len']})
    eq(ed.js("document.querySelectorAll('#editor img.tpw-atom-selected').length"), 1)


@test
def dragging_with_the_copy_key_copies(ed):
    load(ed, 'hello world', 'next paragraph')
    a = select_word(ed, 'hello', 'world')
    drag(ed, a, text_point(ed, 'next', 5), copy=True)
    eq(ed.texts(), ['hello world', 'next worldparagraph'])
    ed.press('Mod+z')
    eq(ed.texts(), ['hello world', 'next paragraph'])


@test
def dropping_inside_the_selection_changes_nothing(ed):
    load(ed, 'hello wonderful world', 'next')
    a = select_word(ed, 'hello', 'wonderful')
    sel = ed.sel()
    r = ed.leaf('hello')
    for copy in (False, True):
        hidden = []
        drag(ed, a, text_point(ed, 'hello', 8), copy=copy,
             before_drop=lambda: hidden.append(ed.js("document.querySelector('.tpw-drop-cursor').hidden")))
        eq(ed.texts(), ['hello wonderful world', 'next'])
        eq(hidden, [True])
        ed.select(sel['anchor'], sel['head'])
    assert not ed.js('tpw.view.canUndo()'), 'no undo entry for nothing'


@test
def dragging_keeps_formats_comments_and_emoji(ed):
    load(ed, 'a \U0001F600bold\U0001F601 word', 'next \U0001F602 line')
    r = ed.leaf('a ')
    ed.js("""(p) => {
      tpw.editor.toggleMark(p, p + 8, 1, true, 1, 0);
      tpw.editor.setMarkAttr(p, p + 8, 'comment', 'c1', 1, 0);
      tpw.view.refresh();
    }""", r['start'] + 2)
    a = select_word(ed, 'a ', '\U0001F600bold\U0001F601')
    drag(ed, a, text_point(ed, 'next', 7))
    eq(ed.texts(), ['a  word', 'next \U0001F602\U0001F600bold\U0001F601 line'])
    at = ed.leaf('next')['start'] + 9
    eq(ed.js("(p) => [tpw.editor.marksAt(p) & 1, tpw.editor.markAttrsAt(p).comment]", at), [1, 'c1'], 'the comment goes with its text')


@test
def dragging_across_blocks_moves_their_kinds(ed):
    load(ed, 'intro', 'first item', 'second item', 'outro')
    a, b = ed.leaf('first'), ed.leaf('second')
    ed.js("(a) => { tpw.editor.setBlockKind(a[0], a[1], 9, 1, 0); tpw.view.refresh(); }", [a['start'], b['start']])
    b = ed.leaf('second')
    ed.select(a['start'], b['start'] + b['len'])
    drag(ed, text_point(ed, 'first', 3), text_point(ed, 'outro', 5))
    texts = [(k, t) for k, t, _ in ed.leaves() if t]
    eq([t for _, t in texts][:1], ['intro'])
    assert 'second item' in [t for _, t in texts], texts
    ed.press('Mod+z')
    eq(ed.texts(), ['intro', 'first item', 'second item', 'outro'])


@test
def a_line_moved_with_its_break_stays_a_line(ed):
    def lines():
        return ed.js("tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => [b.kind, b.text, b.attrs ?? {}])")
    start = [[1, 'AAA', {}], [0, 'BBB', {'lineheight': '2', 'spacebefore': '12'}], [0, 'CCC', {}], [9, 'DDD', {}]]
    moved = [start[0], start[2], start[1], start[3]]
    for how in ('drag', 'cut and paste', 'suggest'):
        load(ed, 'AAA', 'BBB', 'CCC', 'DDD')
        ed.js("""() => {
          const [a, b, , d] = tpw.view.leaves;
          tpw.editor.setBlockKind(a.start, a.start, 1, 1, 0);
          tpw.editor.setBlockKind(d.start, d.start, 9, 1, 0);
          tpw.editor.setBlockAttr(b.start, b.start, 'lineheight', '2', 1, 0);
          tpw.editor.setBlockAttr(b.start, b.start, 'spacebefore', '12', 1, 0);
          tpw.view.refresh();
        }""")
        eq(lines(), start)
        if how == 'suggest':
            ed.js("tpw.view.setMode('suggest')")
        ed.caret('BBB')
        ed.press('Shift+ArrowDown')
        eq(ed.sel(), {'anchor': ed.leaf('BBB')['start'], 'head': ed.leaf('CCC')['start']})
        if how == 'cut and paste':
            ed.js("""() => {
              window.dt = new DataTransfer();
              tpw.view.root.dispatchEvent(new ClipboardEvent('cut', { clipboardData: dt, bubbles: true, cancelable: true }));
            }""")
            eq(ed.texts(), ['AAA', 'CCC', 'DDD'])
            ed.caret('DDD')
            ed.js("tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))")
        else:
            drag(ed, text_point(ed, 'BBB', 2), text_point(ed, 'DDD', 0))
        if how == 'suggest':
            eq(ed.texts(), ['AAA', 'BBB', 'CCC', 'BBB', 'DDD'])
            ed.js('tpw.suggestions.acceptAll()')
        eq(lines(), moved, how)
        ed.js("tpw.view.setMode('edit')")


@test
def text_dropped_on_an_image_goes_after_it(ed):
    load(ed, 'hello world', image(), 'end')
    a = select_word(ed, 'hello', 'world')
    x, y = middle(ed, '#editor img')
    drag(ed, a, [x, y - 60])
    eq([t[:6] for t in ed.texts()], ['hello ', '![pic]', 'world', 'end'])


@test
def an_image_can_go_above_the_first_block_and_beside_itself_stays(ed):
    load(ed, 'above', image(), 'below')
    x, y = text_point(ed, 'above', 2)
    drag(ed, middle(ed, '#editor img'), [x, y + 6])
    eq([t[:6] for t in ed.texts()], ['above', '![pic]', 'below'], 'it is already there')
    assert not ed.js('tpw.view.canUndo()')
    drag(ed, middle(ed, '#editor img'), [x, y - 6])
    eq([t[:6] for t in ed.texts()], ['![pic]', 'above', 'below'])
    drag(ed, middle(ed, '#editor img'), [text_point(ed, 'below', 1)[0], text_point(ed, 'below', 1)[1] + 6], copy=True)
    eq([t[:6] for t in ed.texts()], ['![pic]', 'above', 'below', '![pic]'])


@test
def nothing_moves_in_read_only(ed):
    load(ed, 'hello world', image(), 'next paragraph')
    a = select_word(ed, 'hello', 'world')
    ed.js('tpw.view.setReadOnly(true)')
    texts = ed.texts()
    drag(ed, a, text_point(ed, 'next', 5))
    eq(ed.texts(), texts)
    drag(ed, middle(ed, '#editor img'), text_point(ed, 'next', 5))
    eq(ed.texts(), texts)
    ed.js('tpw.view.setReadOnly(false)')
    eq(ed.js('tpw.view.dragging'), None)
    assert not ed.js('tpw.view.canUndo()')


@test
def a_peers_edit_during_a_drag_is_kept(ed):
    load(ed, 'hello world', 'next paragraph')
    a = select_word(ed, 'hello', 'world')
    p = ed.leaf('hello')['start']

    def peer():
        ed.js("""(p) => tpw.view.applyUntracked((e) => {
          e.applyEdit(p, p, 'oh ', 2, 0, 0);
          e.applyEdit(p + 11, p + 11, '--', 2, 0, 0);
        })""", p)
    drag(ed, a, text_point(ed, 'next', 5), before_drop=peer)
    eq(ed.texts(), ['oh hello ', 'next wo--rldparagraph'])


@test(backends=['wasm'])
def dragging_into_and_out_of_a_merged_cell(ed):
    ed.open()
    load_merged = """() => {
      const e = tpw.editor;
      e.load(['hello world', 'end'].join(String.fromCharCode(10)), 0);
      tpw.view.refresh();
      tpw.view.focus();
      const l = tpw.view.leaves[1];
      tpw.view.setSelection(l.start);
      tpw.view.insertTable(2, 2);
      const cell = tpw.view.leaves.find((r) => r.depth > 0);
      e.tableMergeCells(cell.start, 0, 0, 0, 1, 1, 0);
      e.applyEdit(cell.start, cell.start, 'merged cell', 1, 0, -1);
      tpw.view.refresh();
    }"""
    ed.js(load_merged)
    a = select_word(ed, 'hello', 'world')
    drag(ed, a, text_point(ed, 'merged', 7))
    assert ed.leaf('hello')['text'] == 'hello '
    eq(ed.leaf('merged')['text'], 'merged worldcell')
    a = select_word(ed, 'merged', 'world')
    drag(ed, a, text_point(ed, 'hello', 6))
    eq(ed.leaf('hello')['text'], 'hello world')
    eq(ed.leaf('merged')['text'], 'merged cell')
    eq(ed.js("document.querySelectorAll('#editor td[colspan]').length"), 1)


@test(backends=['wasm'])
def text_dragged_with_a_part_of_a_table_is_there_once(ed):
    """The rows it reaches into came along whole, and the cells outside the
    selection were then in both places."""
    ed.open()
    for how in ('edit', 'suggest', 'cut and paste'):
        ed.js("""() => {
          const e = tpw.editor;
          tpw.view.setMode('edit');
          e.load(['intro', 'before', 'end'].join(String.fromCharCode(10)), 0);
          tpw.view.refresh();
          tpw.view.focus();
          tpw.view.setSelection(tpw.view.leaves[2].start);
          tpw.view.insertTable(2, 2);
          const cells = tpw.view.leaves.filter((r) => r.depth > 0);
          ['a1', 'b1', 'a2', 'b2'].map((t, i) => [cells[i].start, t]).reverse().forEach(([at, t]) => e.applyEdit(at, at, t, 1, 0, 0));
          tpw.view.refresh();
        }""")
        start = ed.texts()
        ed.js("(how) => tpw.view.setMode(how === 'suggest' ? how : 'edit')", how)
        ed.select(ed.leaf('before')['start'] + 3, ed.leaf('a1')['start'] + 2)
        if how == 'cut and paste':
            transfer = "(type) => tpw.view.root.dispatchEvent(new ClipboardEvent(type, { clipboardData: (window.dt ??= new DataTransfer()), bubbles: true, cancelable: true }))"
            ed.js(transfer, 'cut')
            ed.caret('intro', 2)
            ed.js(transfer, 'paste')
        else:
            drag(ed, text_point(ed, 'before', 5), text_point(ed, 'intro', 2))
        texts = ed.texts()
        eq([texts.count(t) for t in ('b1', 'a2', 'b2')], [1, 1, 1], how)
        eq(texts[:1], ['inore'], how)
        eq(texts.count('a1'), 2 if how == 'suggest' else 1, how)
        for _ in range(2 if how == 'cut and paste' else 1):
            ed.press('Mod+z')
        eq(ed.texts(), start, how)


@test
def dragging_in_a_long_document(ed):
    load(ed, *[f'line {i} here' for i in range(2600)])
    a = select_word(ed, 'line 3 ', 'here')
    drag(ed, a, text_point(ed, 'line 12 ', 8))
    eq([ed.leaf('line 3 ')['text'], ed.leaf('line 12 ')['text']], ['line 3 ', 'line 12 herehere'])
    ed.press('Mod+z')
    eq([ed.leaf('line 3 ')['text'], ed.leaf('line 12 ')['text']], ['line 3 here', 'line 12 here'])


# --- hooks and uploads

PASTE_FILE = """(a) => {
  const dt = (%s)(a);
  document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}""" % MAKE_FILE

# An uploader the test settles by hand, through __up.
UPLOADER = """() => {
  window.__up = [];
  window.__off = tpw.view.use({ name: 'up', uploadImage: (file) => new Promise((ok, no) => window.__up.push({ ok, no, name: file.name, size: file.size, type: file.type })) });
}"""
URL = 'https://example.test/a.png'


def paste_file(ed, name='shot.png', size=None):
    ed.js(PASTE_FILE, {'name': name, 'size': size} if size else {'name': name, 'b64': PIXEL})


def settle(ed, url=URL, i=0):
    ed.js("(a) => (a.url ? __up[a.i].ok(a.url) : __up[a.i].no(new Error('refused')))", {'url': url, 'i': i})
    ed.page.wait_for_timeout(30)


@test
def a_picture_that_lands_late_leaves_the_keyboard_where_it_went(ed):
    """It is read first, and by then the writer may be in the title above."""
    load(ed, 'one')
    ed.js("""() => {
      const title = document.createElement('input');
      title.id = 'title';
      document.body.prepend(title);
      const wait = new Promise((ok) => { window.__read = ok; });
      for (const [on, name] of [[Blob.prototype, 'arrayBuffer'], [FileReader.prototype, 'readAsDataURL']]) {
        const real = on[name];
        on[name] = function (...a) { return wait.then(() => real.apply(this, a)); };
      }
    }""")
    ed.caret('one', None)
    paste_file(ed)
    ed.page.click('#title')
    ed.page.keyboard.type('My ')
    ed.js('__read()')
    ed.page.wait_for_function("document.querySelector('#editor img')")
    ed.page.keyboard.type('title')
    eq(ed.js("document.getElementById('title').value"), 'My title')
    eq(ed.texts()[0], 'one')
    # Who stayed goes on typing after the picture.
    ed.caret('one', None)
    paste_file(ed, 'two.png')
    ed.page.wait_for_function("document.querySelectorAll('#editor img').length === 2")
    ed.type('x')
    assert 'x' in ''.join(t for t in ed.texts() if 'data:' not in t), ed.texts()


@test
def a_picture_that_lands_late_replaces_only_what_was_selected_when_it_was_pasted(ed):
    slow = """() => {
      const wait = new Promise((ok) => { window.__read = ok; });
      for (const [on, name] of [[Blob.prototype, 'arrayBuffer'], [FileReader.prototype, 'readAsDataURL']]) {
        const real = on[name];
        on[name] = function (...a) { return wait.then(() => real.apply(this, a)); };
      }
    }"""
    word = "(at) => { const r = tpw.view.leaves[0]; tpw.view.setSelection(r.start + at, r.start + at + 4); }"
    load(ed, 'one two four')
    ed.js(slow)
    ed.caret('one two four', None)
    paste_file(ed)
    # A word they select while the file is read is no place for it.
    ed.js(word, 8)
    ed.js('__read()')
    ed.page.wait_for_function("document.querySelector('#editor img')")
    eq(ed.texts()[0], 'one two four')
    # One that was selected all the time goes, with an edit above it or not.
    load(ed, 'one two four')
    ed.js(slow)
    ed.js(word, 8)
    paste_file(ed)
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(tpw.view.leaves[0].start, tpw.view.leaves[0].start, 'AB', 2, 0, -1))")
    ed.js('__read()')
    ed.page.wait_for_function("document.querySelector('#editor img')")
    eq(ed.texts()[0], 'ABone two ')


@test
def a_pasted_picture_shows_whole_unless_the_reader_scrolled_away(ed):
    top = "document.getElementById('scroller').scrollTop"
    tall = png(300, 300)
    loaded = "[...document.querySelectorAll('#editor img')].some((i) => i.complete && i.naturalHeight === 300)"
    load(ed, *['a line of text'] * 60)
    ed.caret('a line of text', 3, nth=30)
    ed.js(PASTE_FILE, {'name': 'tall.png', 'b64': tall})
    ed.page.wait_for_function(loaded)
    ed.page.wait_for_timeout(200)
    room = ed.js("""(() => {
      const i = document.querySelector('#editor img').getBoundingClientRect();
      const s = document.getElementById('scroller').getBoundingClientRect();
      return [i.top - s.top, s.bottom - i.bottom];
    })()""")
    assert min(room) >= 0, room
    # An upload holds this one back until the reader is somewhere else.
    load(ed, *['a line of text'] * 60)
    ed.caret('a line of text', 3, nth=30)
    ed.js(UPLOADER)
    ed.js(PASTE_FILE, {'name': 'tall.png', 'b64': tall})
    ed.js(f'void ({top} = 100)')
    ed.page.wait_for_timeout(50)
    ed.js('(u) => __up[0].ok(u)', f'data:image/png;base64,{tall}')
    ed.page.wait_for_timeout(400)
    eq(ed.js(top), 100)


@test
def an_upload_never_puts_the_bytes_in_the_document(ed):
    load(ed, 'above', 'line')
    ed.js("""() => {
      window.__data = false;
      const look = () => { if (tpw.editor.textContent(0, tpw.editor.len()).includes('data:')) window.__data = true; };
      tpw.view.use({ uploadImage: () => new Promise((ok) => setTimeout(() => ok('https://example.test/a.png'), 200)) });
      window.__timer = setInterval(look, 5);
    }""")
    ed.caret('line', None)
    paste_file(ed)
    eq(len(ed.leaves()), 3, 'the placeholder is there at once')
    ed.caret('above', 0)
    ed.type('typed')
    ed.press('Enter')
    ed.page.wait_for_function("[...document.querySelectorAll('#editor img')].some((i) => i.src === 'https://example.test/a.png')")
    eq(ed.texts(), ['typed', 'above', 'line', f'![shot]({URL})'])
    eq(ed.js('__data'), False)
    eq(ed.sel()['head'], ed.leaf('above')['start'], 'the caret stays where the user types')


@test
def a_failed_upload_leaves_no_image(ed):
    load(ed, 'one', 'two')
    ed.js(UPLOADER)
    for text, off, sel in [('one', None, None), ('one', 1, None), ('two', 0, None)]:
        ed.caret(text, off)
        before = ed.texts()
        paste_file(ed)
        assert ed.texts() != before
        settle(ed, None, ed.js('__up.length') - 1)
        eq(ed.texts(), before, f'pasted at {off} of {text}')
        assert not ed.js('tpw.view.canUndo()'), 'nothing of it to undo'
    eq(ed.js("document.querySelector('.tpw-toast:not([hidden])').textContent"), 'shot.png could not be uploaded.')


@test
def one_undo_takes_out_an_uploaded_image_and_redo_brings_it_back(ed):
    load(ed, 'one', 'two')
    ed.js(UPLOADER)
    ed.caret('one', None)
    paste_file(ed)
    settle(ed)
    eq(ed.texts(), ['one', f'![shot]({URL})', 'two'])
    ed.press('Mod+z')
    eq(ed.texts(), ['one', 'two'])
    ed.press('Mod+Shift+z')
    eq(ed.texts(), ['one', f'![shot]({URL})', 'two'])


@test
def an_upload_that_ends_after_an_undo_is_there_on_redo(ed):
    load(ed, 'one', 'two')
    ed.js(UPLOADER)
    ed.caret('one', None)
    paste_file(ed)
    ed.press('Mod+z')
    settle(ed)
    eq(ed.texts(), ['one', 'two'])
    ed.press('Mod+Shift+z')
    ed.page.wait_for_timeout(50)
    eq(ed.texts(), ['one', f'![shot]({URL})', 'two'])


@test
def an_upload_finds_a_placeholder_that_was_dragged_away(ed):
    load(ed, 'one', 'two', 'three')
    ed.js(UPLOADER)
    ed.caret('one', None)
    paste_file(ed)
    x, y = text_point(ed, 'three', 2)
    drag(ed, middle(ed, '#editor .tpw-image-missing'), [x, y + 7])
    eq([t[:5] for t in ed.texts()], ['one', 'two', 'three', '![sho'])
    settle(ed)
    eq(ed.texts(), ['one', 'two', 'three', f'![shot]({URL})'])


@test
def a_comment_being_written_outlasts_an_upload(ed):
    """Whether anything is written yet or not, and whether the picture lands or
    is taken out."""
    load(ed, 'one', 'two')
    ed.js(UPLOADER)
    for i, (typed, url) in enumerate((('', URL), ('too', URL), ('too', None))):
        ed.caret('one', None)
        paste_file(ed)
        ed.page.wait_for_function('(n) => __up.length === n', arg=i + 1)
        ed.js("(() => { const r = tpw.view.leaves.find((l) => l.text.includes('tpw-upload')); tpw.view.focus(); tpw.view.setSelection(r.start, r.start + r.len); })()")
        ed.page.keyboard.press(f'{MOD}+Alt+KeyM')
        ed.page.wait_for_function("document.activeElement?.closest('.tpw-cc-new')")
        ed.page.keyboard.type(typed)
        settle(ed, url, i)
        ed.page.keyboard.type(' dark')
        eq(ed.js("[Boolean(document.activeElement?.closest('.tpw-cc-new')), document.activeElement.value]"), [True, f'{typed} dark'], str((typed, url)))
        ed.page.keyboard.press(f'{MOD}+Enter')
        ed.page.wait_for_timeout(50)
        eq(ed.js("[...tpw.comments.store.threads.values()].filter((t) => t.text.endsWith('dark')).length"), i + 1 if url else i, str((typed, url)))


@test
def an_upload_ends_in_a_view_that_became_read_only(ed):
    load(ed, 'one')
    ed.js(UPLOADER)
    ed.caret('one', None)
    paste_file(ed)
    ed.js('tpw.view.setReadOnly(true)')
    settle(ed)
    eq(ed.texts(), ['one', f'![shot]({URL})'])


@test
def an_address_no_browser_should_load_counts_as_a_failed_upload(ed):
    load(ed, 'one')
    ed.js(UPLOADER)
    for i, url in enumerate(['javascript:alert(1)', 'blob:https://x/1']):
        ed.caret('one', None)
        paste_file(ed)
        settle(ed, url, i)
        eq(ed.texts(), ['one'], url)
    paste_file(ed)
    settle(ed, '/up/a (1).png', 2)
    assert re.fullmatch(r'!\[shot\]\(http://[^)\s]+/up/a%20%281%29\.png\)', ed.texts()[1]), ed.texts()[1]


@test
def pictures_inside_pasted_html_are_uploaded_too(ed):
    load(ed, 'one')
    ed.js(UPLOADER)
    ed.caret('one', None)
    ed.js(PASTE, {'html': f'<p>a</p><img alt="pic" src="{IMG}"><p>b</p>', 'text': 'a'})
    eq(ed.js('__up.map((u) => [u.name, u.type])'), [['pic.png', 'image/png']])
    assert 'data:' not in ''.join(ed.texts()), ed.texts()
    settle(ed)
    eq(ed.texts(), ['onea', f'![pic]({URL})', 'b'])


@test
def a_big_file_is_fine_with_an_uploader(ed):
    load(ed, 'one')
    ed.js(UPLOADER)
    paste_file(ed, size=12 * 1024 * 1024)
    eq(ed.js('__up[0].size'), 12 * 1024 * 1024)
    settle(ed)
    assert any(URL in t for t in ed.texts())


@test
def a_plugin_can_take_over_paste_and_drop(ed):
    load(ed, 'one', 'two')
    ed.js("""() => {
      window.__got = [];
      tpw.view.use({
        handlePaste(view, event, ir) { window.__got.push(['paste', event.type, ir.length, view === tpw.view]); return true; },
        handleDrop(view, event, ir, pos) { window.__got.push(['drop', event.type, ir[0].inlines[0].text, pos]); return true; },
      });
    }""")
    ed.caret('one', 1)
    ed.js(PASTE, {'text': 'pasted'})
    paste_file(ed)
    drop(ed, text_point(ed, 'two', 1), text='dropped')
    eq(ed.texts(), ['one', 'two'])
    eq(ed.js('__got'), [['paste', 'paste', 1, True], ['paste', 'paste', 0, True], ['drop', 'drop', 'dropped', ed.leaf('two')['start'] + 1]])
    assert not ed.js('tpw.view.canUndo()')


@test
def a_plugin_can_change_what_is_pasted(ed):
    load(ed, 'one ')
    ed.js("""() => {
      tpw.view.use({ name: 'broken', transformPasted() { throw new Error('x'); }, handlePaste() { throw new Error('y'); } });
      tpw.view.use({ transformPasted: (ir) => ir.map((b) => ({ ...b, inlines: b.inlines.map((r) => ({ ...r, text: r.text.toUpperCase() })) })) });
    }""")
    ed.caret('one', None)
    ed.js(PASTE, {'html': '<p>a <b>bold</b> word</p>', 'text': 'a bold word'})
    eq(ed.texts(), ['one A BOLD WORD'])
    eq(ed.js("document.querySelector('#editor strong').textContent"), 'BOLD')
    drop(ed, text_point(ed, 'one', 0), text='x')
    eq(ed.texts(), ['Xone A BOLD WORD'])


def drop(ed, at, text='', html=''):
    ed.js("""(a) => {
      const dt = new DataTransfer();
      if (a.text) dt.setData('text/plain', a.text);
      if (a.html) dt.setData('text/html', a.html);
      const el = document.elementFromPoint(a.x, a.y);
      for (const type of ['dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, clientX: a.x, clientY: a.y, bubbles: true, cancelable: true }));
    }""", {'x': at[0], 'y': at[1], 'text': text, 'html': html})


@test
def text_and_html_from_outside_land_at_the_pointer(ed):
    load(ed, 'one two', 'three')
    ed.caret('three', 0)
    drop(ed, text_point(ed, 'one', 4), text='plain ')
    drop(ed, text_point(ed, 'three', 5), html='<p>and <i>html</i></p>')
    eq(ed.texts(), ['one plain two', 'threeand html'])


@test
def the_drop_line_is_under_the_pointer_on_a_page_the_host_zooms_or_scales(ed):
    """Zoom on the page, as a zoom control sets it, scales the line's place and
    size along with the text, and a scaled page moves what is fixed in it."""
    for style in ('', 'zoom: 1.5', 'transform: scale(1.3); transform-origin: top left'):
        load(ed, 'one two', image(), 'three')
        ed.js("(s) => { document.getElementById('page').style.cssText += ';' + s; }", style)
        got = ed.js("""() => {
          const v = tpw.view;
          const over = (leaf, x, y) => {
            const dt = new DataTransfer();
            dt.setData('text/plain', 'zz');
            leaf.el.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
            const l = document.querySelector('.tpw-drop-cursor').getBoundingClientRect();
            return [l.left, l.top, l.width, l.height];
          };
          const text = v.leaves[0];
          const c = v._caretRect(text, text.start + 4);
          const pic = v.leaves[1];
          const p = pic.el.getBoundingClientRect();
          return {
            caret: [c.left, c.top, c.bottom - c.top], line: over(text, c.left, (c.top + c.bottom) / 2),
            block: [p.left, p.bottom, p.width], under: over(pic, p.left + 5, p.bottom - 3),
          };
        }""")
        near = lambda a, b: abs(a - b) <= 2
        x, top, width, height = got['line']
        assert near(x + width / 2, got['caret'][0]) and near(top, got['caret'][1]) and near(height, got['caret'][2]), (style, got)
        x, top, width, height = got['under']
        assert near(x, got['block'][0]) and near(top + height / 2, got['block'][1]) and near(width, got['block'][2]), (style, got)


@test(backends=['wasm'])
def cells_dropped_on_a_table_fill_its_cells(ed):
    load(ed, 'end')
    ed.caret('end', 0)
    ed.js("tpw.view.insertTable(2, 2)")
    r = box(ed, '#editor td')
    drop(ed, [r[0] + 10, r[1] + r[3] / 2], text='a\tb\nc\td')
    eq(ed.js("[...document.querySelectorAll('#editor td')].map((c) => c.textContent)"), ['a', 'b', 'c', 'd'])


@test
def an_upload_that_ends_while_composing_leaves_the_word_alone(ed):
    load(ed, 'one', 'two')
    ed.js(UPLOADER)
    ed.caret('one', None)
    paste_file(ed)
    ed.caret('two', None)
    c = cdp(ed)
    comp(c, '\u306b')
    settle(ed)
    assert composing(ed), 'the composition goes on'
    comp(c, '\u306b\u307b')
    commit(c, '\u65e5\u672c')
    ed.page.wait_for_timeout(50)
    eq(ed.texts(), ['one', f'![shot]({URL})', 'two\u65e5\u672c'])


@test
def an_upload_finds_a_placeholder_far_out_of_view(ed):
    load(ed, *[f'line {i} here' for i in range(2600)])
    ed.js(UPLOADER)
    ed.caret('line 3 ', None)
    paste_file(ed)
    paste_file(ed, name='second.png')
    ed.js("tpw.view.setCaret(tpw.editor.len() - 1)")
    ed.page.wait_for_timeout(100)
    eq(ed.js("document.querySelectorAll('#editor .tpw-image-missing').length"), 0, 'it is not drawn')
    settle(ed, None, 1)
    settle(ed)
    eq(ed.js("tpw.editor.blockCount()"), 2601)
    text = ed.js("tpw.editor.textContent(0, 200)")
    assert URL in text and 'tpw-upload' not in ed.js("tpw.editor.textContent(0, tpw.editor.len())"), text


@test(backends=['wasm'])
def uploads_in_a_list_in_a_cell(ed):
    load(ed, 'end')
    ed.caret('end', 0)
    ed.js("""() => {
      tpw.view.insertTable(2, 2);
      const cell = tpw.view.leaves.find((r) => r.depth > 0);
      tpw.editor.applyEdit(cell.start, cell.start, 'item', 1, 0, -1);
      tpw.editor.setBlockKind(cell.start, cell.start, 9, 1, 0);
      tpw.view.refresh();
    }""")
    ed.js(UPLOADER)
    kinds = ed.js("tpw.view.leaves.map((r) => [r.kind, r.text])")
    for i, url in enumerate([None, URL]):
        ed.caret('item', None)
        paste_file(ed)
        assert any('tpw-upload' in t for t in ed.texts())
        settle(ed, url, i)
        if not url:
            eq(ed.js("tpw.view.leaves.map((r) => [r.kind, r.text])"), kinds, 'as before the paste')
    eq(ed.js("document.querySelector('#editor td').querySelectorAll('img').length"), 1, 'in the cell it was pasted in')
    eq(ed.js("document.querySelectorAll('#editor td').length"), 4)


@test
def an_upload_while_a_peer_edits_converges(ed):
    p = open_collab(ed.page, ed.backend, 'latency=100')
    eq(p.evaluate("[...tpwc.clients.values()].every((c) => c.ui.page.querySelector('.tpw-image-form'))"), True, 'each editor has the controls')
    p.evaluate("""() => {
      window.__up = [];
      tpwc.clients.get('alice').view.use({ uploadImage: () => new Promise((ok) => window.__up.push(ok)) });
    }""")
    place(p, 'alice', 'Move the', None)
    p.evaluate("""(a) => {
      const dt = (%s)(a);
      tpwc.clients.get('alice').view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'name': 'shot.png', 'b64': PIXEL})
    place(p, 'bob', 'Each ', 0)
    p.keyboard.type('Bob first. ')
    p.keyboard.press('Enter')
    p.evaluate("(url) => __up[0](url)", URL)
    wait_converged(p)
    for client in ('alice', 'bob'):
        got = texts_of(p, client)
        at = got.index(f'![shot]({URL})')
        assert 'Move the' in got[at - 1], got[at - 1]
        assert not any('tpw-upload' in t for t in got), got


# --- the controls

@test
def the_toolbar_inserts_an_image_from_an_address(ed):
    load(ed, 'one', 'two')
    ed.caret('one', None)
    ed.js("tpw.formatBar.buttons.image.click()")
    eq(ed.js("document.activeElement.className"), 'tpw-image-url')
    ed.page.fill('.tpw-image-url', 'javascript:alert(1)')
    ed.press('Enter')
    eq(ed.js("document.querySelector('.tpw-image-url').getAttribute('aria-invalid')"), 'true')
    ed.page.fill('.tpw-image-url', 'example.test/a_(1).png')
    ed.page.fill('.tpw-image-new-alt', 'A cat] \U0001F431')
    ed.press('Enter')
    eq(ed.texts(), ['one', '![A cat \U0001F431](https://example.test/a_%281%29.png)', 'two'])
    eq(ed.js("document.querySelector('.tpw-image-form').hidden"), True)
    ed.type('x')
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(ed.texts(), ['one', 'two'])


@test
def the_toolbar_inserts_an_image_file(ed):
    load(ed, 'one', 'two')
    ed.caret('one', None)
    ed.js("tpw.formatBar.buttons.image.click()")
    ed.page.fill('.tpw-image-new-alt', 'chosen')
    ed.page.set_input_files('.tpw-image-file', [{'name': 'f.png', 'mimeType': 'image/png', 'buffer': base64.b64decode(PIXEL)}])
    ed.page.wait_for_function("tpw.view.leaves.length === 3")
    eq(ed.texts()[1], f'![chosen](data:image/png;base64,{PIXEL})')


def pick(ed):
    ed.page.mouse.click(*middle(ed, '#editor img'))
    ed.page.wait_for_selector('.tpw-image-tools:not([hidden])')


@test
def the_popover_changes_alt_and_width(ed):
    load(ed, 'one', image('pic'), 'two')
    pick(ed)
    eq(ed.js("document.querySelector('.tpw-image-alt').value"), 'pic')
    ed.page.fill('.tpw-image-alt', 'a \U0001F600 face')
    ed.press('Enter')
    eq(ed.texts()[1], image('a \U0001F600 face'))
    room = ed.js("document.querySelector('.tpw-atom-block').clientWidth")
    ed.page.click('.tpw-image-widths [data-width="50"]')
    eq(ed.texts()[1], image('a \U0001F600 face', width=round(room / 2 + 1e-9)))
    eq(ed.js("document.querySelector('[data-width=\"50\"]').getAttribute('aria-pressed')"), 'true')
    eq(ed.js("document.querySelectorAll('#editor img.tpw-atom-selected').length"), 1, 'still selected')
    ed.press('Mod+z')
    eq(ed.texts()[1], image('a \U0001F600 face'), 'one undo for the width')
    ed.press('Mod+z')
    eq(ed.texts()[1], image('pic'), 'one undo for the alt text')
    assert not ed.js('tpw.view.canUndo()')


@test
def leaving_the_alt_field_keeps_what_was_typed(ed):
    load(ed, 'one', image('pic'), 'two')
    pick(ed)
    ed.page.fill('.tpw-image-alt', 'new')
    ed.page.mouse.click(*text_point(ed, 'one', 2))
    ed.page.wait_for_timeout(50)
    eq(ed.texts()[1], image('new'))
    eq(ed.sel()['head'], ed.leaf('one')['start'] + 2)
    eq(ed.js("document.querySelector('.tpw-image-tools').hidden"), True)
    pick(ed)
    ed.page.fill('.tpw-image-alt', 'dropped')
    ed.press('Escape')
    ed.page.wait_for_timeout(50)
    eq(ed.texts()[1], image('new'), 'Escape gives it up')


@test
def the_popover_works_from_the_keyboard_and_deletes(ed):
    load(ed, 'one', image('pic', width=200), 'two')
    r = ed.leaf('![pic]')
    ed.select(r['start'], r['start'] + r['len'])
    ed.press('Alt+F10')
    eq(ed.js("document.activeElement.className"), 'tpw-image-alt')
    ed.page.click('[data-width="original"]')
    eq(ed.texts()[1], image('pic'))
    ed.page.click('.tpw-image-delete')
    assert not any(t.startswith('![') for t in ed.texts())
    ed.press('Mod+z')
    eq(ed.texts(), ['one', image('pic'), 'two'])


def resize(ed, dx, steps=5, escape=False):
    x, y = middle(ed, '.tpw-image-handle')
    m = ed.page.mouse
    m.move(x, y)
    m.down()
    m.move(x + dx, y + 10, steps=steps)
    if escape:
        ed.press('Escape')
    m.up()


@test
def the_corner_handle_resizes_in_one_step(ed):
    load(ed, 'one', image('pic'), 'two')
    pick(ed)
    seen = ed.js('tpw.editor.changeSeq()')
    resize(ed, -100, escape=True)
    eq([ed.texts()[1], box(ed, '#editor img')[2]], [image('pic'), 400], 'Escape puts it back')
    resize(ed, -100)
    eq(ed.texts()[1], image('pic', width=300))
    eq(ed.js('tpw.editor.changeSeq()') - seen, 1, 'one change')
    resize(ed, -900)
    eq(ed.texts()[1], image('pic', width=40), 'never too small to grab')
    ed.press('Mod+z')
    eq(ed.texts()[1], image('pic', width=300))
    ed.press('Mod+z')
    eq(ed.texts()[1], image('pic'))
    assert not ed.js('tpw.view.canUndo()')


@test
def the_handle_follows_the_alignment(ed):
    load(ed, 'one', image('pic'), 'two')
    for align, dx in [('center', -50), ('right', 100)]:
        r = ed.leaf('![pic]')
        ed.js("(a) => { tpw.editor.setBlockAttr(a.p, a.p, 'align', a.align, 1, 0); tpw.view.refresh(); tpw.view.setCaret(a.p); }", {'p': r['start'], 'align': align})
        pick(ed)
        resize(ed, dx)
        eq(ed.texts()[1], image('pic', width=300), align)
        ed.press('Mod+z')


@test
def a_peers_edit_during_a_resize_does_not_lose_the_image(ed):
    load(ed, 'one', image('pic'), image('other'))
    pick(ed)
    x, y = middle(ed, '.tpw-image-handle')
    m = ed.page.mouse
    m.move(x, y)
    m.down()
    m.move(x - 50, y, steps=3)
    p = ed.leaf('one')['start']
    ed.js("(p) => tpw.view.applyUntracked((e) => e.applyEdit(p, p, 'zero ', 2, 0, 0))", p)
    m.move(x - 100, y, steps=3)
    m.up()
    eq(ed.texts(), ['zero one', image('pic', width=300), image('other')])


@test
def a_read_only_view_offers_no_image_controls(ed):
    load(ed, 'one', image('pic'), 'two')
    pick(ed)
    ed.js('tpw.view.setReadOnly(true)')
    eq(ed.js("[...document.querySelectorAll('.tpw-image-pop, .tpw-image-handle')].map((e) => e.hidden)"), [True, True, True])
    ed.page.mouse.click(*middle(ed, '#editor img'))
    eq(ed.js("document.querySelector('.tpw-image-tools').hidden"), True)
    eq(ed.js("tpw.formatBar.buttons.image.disabled"), True)


@test
def a_file_over_the_limit_shows_why(ed):
    load(ed, 'one')
    paste_file(ed, name='huge.png', size=12 * 1024 * 1024)
    ed.page.wait_for_selector('.tpw-toast:not([hidden])')
    eq(ed.js("document.querySelector('.tpw-toast:not([hidden])').textContent"), 'huge.png is too big. An image can be up to 5 MB.')
    eq(ed.texts(), ['one'])


UPLOADED = 'https://cdn.test/pic/a.png'


def paste_an_upload(p):
    """Alice pastes an image after the paragraph 'Move the...'; the upload
    ends when __up[0] is called."""
    p.evaluate("""() => {
      window.__up = [];
      tpwc.clients.get('alice').view.use({ uploadImage: () => new Promise((ok) => window.__up.push(ok)) });
    }""")
    place(p, 'alice', 'Move the', None)
    p.evaluate("""(a) => {
      const clipboardData = (%s)(a);
      tpwc.clients.get('alice').view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'name': 'shot.png', 'b64': PIXEL})
    wait_converged(p)
    eq([t for t in texts_of(p, 'bob') if 'tpw-upload:' in t][0][:7], '![shot]')


def select_the_image(p, who):
    p.evaluate("""(who) => {
      const { view } = tpwc.clients.get(who);
      const r = view.leaves.find((x) => x.atom);
      view.focus();
      view.setSelection(r.start, r.start + r.len);
    }""", who)


def images(p):
    """Every text with something of an image in it."""
    wait_converged(p)
    return [t for t in texts_of(p, 'alice') if re.search(r'tpw-upload|cdn\.test|!\[|\]\(', t)]


@test(backends=['wasm'])
def an_image_deleted_by_a_peer_as_its_upload_ends_leaves_nothing(ed):
    for offline in [True, False]:
        p = open_collab(ed.page, ed.backend, 'latency=300')
        paste_an_upload(p)
        if offline:
            p.evaluate("tpwc.setOffline('bob', true)")
        select_the_image(p, 'bob')
        p.keyboard.press('Backspace')
        p.evaluate('(url) => __up[0](url)', UPLOADED)
        if offline:
            p.wait_for_timeout(700)
            p.evaluate("tpwc.setOffline('bob', false)")
        eq(images(p), [])
        # Undone, it comes back with the placeholder Bob knew, which Alice's
        # editor fills in again.
        p.evaluate("tpwc.clients.get('bob').view.undo()")
        p.wait_for_function("(url) => tpwc.clients.get('bob').view.leaves.some((r) => r.text === `![shot](${url})`)", arg=UPLOADED)
        eq(images(p), [f'![shot]({UPLOADED})'])


@test
def an_image_put_on_the_line_a_peer_types_on_stays_an_image(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    place(p, 'alice', 'Move the', None)
    p.keyboard.press('Enter')
    wait_converged(p)
    before = texts_of(p, 'bob')
    line = before.index(next(t for t in before if t.startswith('Move the'))) + 1
    eq(before[line], '')
    caret = """([who, line]) => {
      const { view } = tpwc.clients.get(who);
      const at = view.leaves[line].start;
      view.focus();
      view.setSelection(at, at);
    }"""
    p.evaluate("tpwc.setOffline('bob', true)")
    p.evaluate(caret, ['bob', line])
    p.keyboard.type('typed')
    p.evaluate(caret, ['alice', line])
    p.evaluate("""(file) => {
      const { view } = tpwc.clients.get('alice');
      view.use({ uploadImage: () => Promise.resolve(file.url) });
      const clipboardData = (%s)(file);
      view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'name': 'shot.png', 'b64': PIXEL, 'url': UPLOADED})
    p.wait_for_function("(url) => tpwc.clients.get('alice').view.leaves.some((r) => r.atom && r.text.includes(url))", arg=UPLOADED)
    p.evaluate("tpwc.setOffline('bob', false)")
    p.wait_for_function("tpwc.clients.get('alice').view.leaves.some((r) => r.text === 'typed')")
    eq(images(p), [f'![shot]({UPLOADED})'])
    for who in ['alice', 'bob']:
        eq(p.evaluate("(who) => tpwc.clients.get(who).view.leaves.filter((r) => r.atom).length", who), 1)
    p.evaluate("tpwc.clients.get('bob').view.undo()")
    p.wait_for_function("!tpwc.clients.get('alice').view.leaves.some((r) => r.text === 'typed')")
    eq(images(p), [f'![shot]({UPLOADED})'])


@test(backends=['wasm'])
def an_image_moved_by_a_peer_as_its_upload_ends_gets_its_address(ed):
    p = open_collab(ed.page, ed.backend, 'latency=300')
    paste_an_upload(p)
    p.evaluate("""() => {
      const { view } = tpwc.clients.get('bob');
      const r = view.leaves.find((x) => x.atom);
      const source = r.text;
      view.focus();
      view.setSelection(r.start, r.start + r.len);
      const data = new DataTransfer();
      view.root.dispatchEvent(new ClipboardEvent('cut', { clipboardData: data, bubbles: true, cancelable: true }));
      const last = view.leaves.filter((x) => x.depth === 0 && !x.atom).at(-1);
      view.setCaret(last.start + last.len);
      view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      if (!view.leaves.some((x) => x.text === source)) throw new Error('not moved');
    }""")
    p.evaluate('(url) => __up[0](url)', UPLOADED)
    p.wait_for_function("(url) => tpwc.clients.get('bob').view.leaves.some((r) => r.text.includes(url))", arg=UPLOADED)
    eq(images(p), [f'![shot]({UPLOADED})'])


@test(backends=['wasm'])
def of_two_widths_set_at_once_one_counts_and_the_image_stays(ed):
    p = open_collab(ed.page, ed.backend, 'latency=300')
    paste_an_upload(p)
    p.evaluate('(url) => __up[0](url)', IMG)
    p.wait_for_function("document.querySelectorAll('img[src^=\"data:\"]').length >= 2")
    def click_width(who, k):
        select_the_image(p, who)
        p.wait_for_function("(who) => tpwc.clients.get(who).ui.page.querySelector('.tpw-image-widths').offsetParent", arg=who)
        p.evaluate("""([who, k]) => {
          const b = tpwc.clients.get(who).ui.page.querySelectorAll('.tpw-image-widths button')[k];
          b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          b.click();
        }""", [who, k])

    def widths(text):
        return re.findall(r' =(\d+)', text)

    # From its own size, and then from a size it has.
    for a, b in [(0, 1), (2, 3)]:
        click_width('alice', a)
        click_width('bob', b)
        text, = images(p)
        both = widths(text)
        eq(len(both), 2)
        for who in ['alice', 'bob']:
            shown = p.evaluate("(who) => [...tpwc.clients.get(who).view.root.querySelectorAll('img')].map((i) => i.width)", who)
            eq(shown, [int(both[-1])])
    # The next change of width leaves one.
    click_width('alice', 0)
    text, = images(p)
    eq(len(widths(text)), 1)


def give_up_after(p, who, ms):
    """How long a peer's upload may say nothing in this view."""
    p.evaluate('([who, ms]) => { tpwc.clients.get(who).view.uploads.leaseMs = ms; }', [who, ms])


def go_on(p, who, ms):
    """Uploads say this often that they go on. Set once one is under way, as
    nothing here can wait for quiet while they do."""
    p.evaluate("""([who, ms]) => {
      const { uploads } = tpwc.clients.get(who).view;
      clearInterval(uploads._renewing);
      uploads._renewing = setInterval(() => uploads._renew(), ms);
    }""", [who, ms])


def crash(p, who):
    """What a page that crashes leaves: no word more of its uploads."""
    p.evaluate("""(who) => {
      const { uploads } = tpwc.clients.get(who).view;
      clearInterval(uploads._renewing);
      uploads.pending.clear();
    }""", who)


@test
def moving_by_word_stops_at_each_image_formula_and_empty_line(ed):
    load(ed, 'one two', image(), '', '$$x$$', 'three')
    where = """() => {
      const { anchor, head } = tpw.view.getSelection();
      const at = (p) => { const l = tpw.view.index.leafAt(p); return `${tpw.view.leaves.findIndex((r) => r.start === l.start)}:${p === l.start ? 0 : 'end'}`; };
      return [at(anchor), at(head)];
    }"""
    word = 'Alt' if sys.platform == 'darwin' else 'Control'
    there = ['0:end', '1:0', '1:end', '2:0', '3:0', '3:end', '4:0']
    for shift in ['', 'Shift+']:
        for key, stops in [('ArrowRight', there), ('ArrowLeft', there[::-1])]:
            n, end = stops[0].split(':')
            ed.js('([n, end]) => { const l = tpw.view.leaves[n]; tpw.view.setCaret(l.start + (end ? l.len : 0)); }', [int(n), end == 'end'])
            for stop in stops[1:]:
                ed.press(f'{word}+{shift}{key}')
                eq(ed.js(where), [stops[0] if shift else stop, stop])


@test
def a_picture_and_a_formula_in_a_longer_selection_are_shaded_like_the_text(ed):
    load(ed, 'one', image(), '$$x^2$$', 'two')
    # The controls of a selected picture lie over it.
    ed.js("document.head.appendChild(document.createElement('style')).textContent = '.tpw-image-handle, .tpw-image-tools { opacity: 0 }'")

    def drawn(sel):
        # Firefox paints a new selection a frame late.
        ed.page.wait_for_timeout(100)
        return ed.page.locator(f'#editor {sel}').screenshot(caret='hide')
    ls = ed.js('tpw.view.leaves.map((r) => [r.start, r.start + r.len])')
    ed.select(ls[0][0], ls[0][0])
    plain = [drawn('img'), drawn('.tpw-math')]
    for a, b in [(ls[0][0] + 1, ls[3][1]), (ls[3][0] + 1, ls[0][0] + 1)]:
        ed.select(a, b)
        assert drawn('img') != plain[0], 'the picture is shaded'
        assert drawn('.tpw-math') != plain[1], 'the formula is shaded'
        eq(ed.js("document.querySelectorAll('.tpw-atom-selected').length"), 0, 'no frame')
    ed.press('Mod+a')
    assert drawn('img') != plain[0] and drawn('.tpw-math') != plain[1], 'select all'
    ed.select(*ls[1])
    eq(drawn('img') == plain[0], True, 'a picture alone has its frame and no shade')
    ed.select(*ls[2])
    eq(ed.js("document.querySelectorAll('.tpw-math.tpw-atom-selected').length"), 1)
    eq(drawn('.tpw-math') == plain[1], True, 'and so has a formula')


LINK = "document.querySelector('.tpw-link-pop')"
LINKED = "[...document.querySelectorAll('#editor a > img')].map((i) => i.parentNode.getAttribute('href'))"


@test
def a_selected_picture_takes_changes_follows_and_loses_a_link(ed):
    load(ed, 'one', image(), 'two')
    ed.js('window.opened = []; window.open = (...a) => { opened.push(a[0]); }; 0')
    picked = {'anchor': ed.leaf('![pic]')['start'], 'head': ed.leaf('![pic]')['start'] + len(image())}
    pick(ed)
    eq(ed.js("tpw.formatBar.buttons.link.disabled"), False)
    ed.press('Mod+k')
    ed.type('example.com/a')
    ed.press('Enter')
    eq(ed.js(LINKED), ['https://example.com/a'])
    eq(ed.sel(), picked)
    eq(ed.js("tpw.formatBar.buttons.link.getAttribute('aria-pressed')"), 'true')
    eq(ed.js(f"{LINK}.hidden || {LINK}.querySelector('.tpw-link-open').textContent"), 'https://example.com/a', 'the chip shows it')
    a, b = box(ed, '.tpw-link-pop'), box(ed, '.tpw-image-tools')
    assert a[1] >= b[1] + b[3] or b[1] >= a[1] + a[3], f'the chip is beside the picture\'s controls: {a}, {b}'
    ed.press('Alt+Enter')
    ed.page.mouse.move(*middle(ed, '#editor img'))
    ed.page.keyboard.down(MOD)
    ed.page.mouse.click(*middle(ed, '#editor img'))
    ed.page.keyboard.up(MOD)
    eq(ed.js('opened'), ['https://example.com/a'] * 2)
    ed.page.click('[data-cmd="link"]')
    ed.press('Mod+a')
    ed.type('example.com/b')
    ed.press('Enter')
    eq(ed.js(LINKED), ['https://example.com/b'])
    ed.page.click('.tpw-image-widths [data-width="25"]')
    eq(ed.js(LINKED), ['https://example.com/b'], 'a new width keeps it')
    ed.page.click('.tpw-link-remove')
    eq(ed.js(LINKED), [])
    ed.press('Mod+z')
    eq(ed.js(LINKED), ['https://example.com/b'], 'one undo')
    ed.js('tpw.view.setReadOnly(true); opened.length = 0')
    ed.page.mouse.click(*middle(ed, '#editor img'))
    eq(ed.js('opened'), ['https://example.com/b'], 'a reader follows it with a click')


@test
def a_linked_picture_is_copied_pasted_and_dragged_with_its_link(ed):
    load(ed, 'one', image(), 'two')
    pick(ed)
    ed.press('Mod+k')
    ed.type('https://example.com/a')
    ed.press('Enter')
    html = ed.js(COPY)['html']
    assert '<a href="https://example.com/a"><img' in html, html[:300]
    end = ed.leaf('two')['start'] + 3
    ed.select(end, end)
    ed.js(PASTE, {'html': html})
    eq(ed.js(LINKED), ['https://example.com/a'] * 2)
    ed.press('Mod+z')
    drag(ed, middle(ed, '#editor img'), text_point(ed, 'one', 0))
    eq([t[:5] for t in ed.texts()], ['![pic', 'one', 'two'])
    eq(ed.js(LINKED), ['https://example.com/a'])
    ed.js(PASTE, {'html': '<p>x <a href="https://site.test/"><img src="https://site.test/a.png" alt="far"></a> y</p>'})
    assert 'https://site.test/' in ed.js(LINKED), 'from a page'


@test
def an_upload_whose_view_goes_leaves_no_image_with_the_peers(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    before = texts_of(p, 'bob')
    paste_an_upload(p)
    eq(p.evaluate("tpwc.clients.get('alice').view.uploading"), 1)
    p.evaluate("tpwc.clients.get('alice').view.destroy()")
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.every((r) => !r.text.includes('tpw-upload'))")
    eq(texts_of(p, 'bob'), before)


@test
def an_upload_is_with_the_peers_again_when_its_page_was_only_asked_to_close(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    paste_an_upload(p)
    there = texts_of(p, 'bob')
    gone = [t for t in there if 'tpw-upload' not in t]
    # Firefox closes the sockets before the page hears that it goes.
    early = p.evaluate("'mozInnerScreenX' in window")
    for back in ["window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }))", '__up[0](%r)' % UPLOADED]:
        p.evaluate("void window.dispatchEvent(new Event('beforeunload'))")
        wait_converged(p)
        eq(texts_of(p, 'bob'), gone if early else there)
        eq(p.evaluate("tpwc.clients.get('alice').view.uploading"), 1)
        p.evaluate(f'void {back}')
        p.wait_for_function("tpwc.clients.get('bob').view.leaves.some((r) => r.atom)")
        wait_converged(p)
        eq([re.sub('tpw-upload:.*[)]', ')', t) for t in texts_of(p, 'bob')],
           [re.sub('tpw-upload:.*[)]', f'{UPLOADED})' if '__up' in back else ')', t) for t in there])


@test
def an_upload_nobody_goes_on_with_is_taken_out_and_one_that_takes_long_is_not(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    before = texts_of(p, 'bob')
    for who in ('alice', 'bob'):
        give_up_after(p, who, 1000)
    paste_an_upload(p)
    go_on(p, 'alice', 100)
    p.wait_for_timeout(2500)
    eq(len([t for t in texts_of(p, 'bob') if 'tpw-upload:' in t]), 1, 'the upload goes on')
    p.evaluate('(url) => __up[0](url)', UPLOADED)
    eq(images(p), [f'![shot]({UPLOADED})'])
    p.evaluate("tpwc.clients.get('alice').view.undo()")
    wait_converged(p)
    eq(texts_of(p, 'bob'), before)
    # Both notice, and what they do about it is one thing.
    paste_an_upload(p)
    crash(p, 'alice')
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.every((r) => !r.text.includes('tpw-upload'))")
    wait_converged(p)
    eq(texts_of(p, 'alice'), before)
    eq(texts_of(p, 'bob'), before)


@test
def a_view_that_cannot_hear_its_peers_gives_up_nothing(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    give_up_after(p, 'bob', 400)
    p.evaluate("tpwc.clients.get('bob').view.setConnected(false)")
    paste_an_upload(p)
    crash(p, 'alice')
    p.wait_for_timeout(900)
    eq(len([t for t in texts_of(p, 'bob') if 'tpw-upload:' in t]), 1)
    p.evaluate("tpwc.clients.get('bob').view.setConnected(true)")
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.every((r) => !r.text.includes('tpw-upload'))")


@test
def an_image_whose_uploader_was_away_past_the_lease_comes_back_with_it(ed):
    # In the mock a peer's delete of an image leaves an address set meanwhile.
    for ends in ['away', 'later'] if ed.backend == 'wasm' else ['later']:
        p = open_collab(ed.page, ed.backend, 'latency=30')
        before = texts_of(p, 'bob')
        give_up_after(p, 'bob', 1000)
        paste_an_upload(p)
        p.evaluate("tpwc.setOffline('alice', true)")
        p.wait_for_function("tpwc.clients.get('bob').view.leaves.every((r) => !r.text.includes('tpw-upload'))")
        eq(texts_of(p, 'bob'), before)
        give_up_after(p, 'bob', 60_000)
        if ends == 'away':
            p.evaluate('(url) => __up[0](url)', UPLOADED)
            p.wait_for_function("(url) => tpwc.clients.get('alice').view.leaves.some((r) => r.text.includes(url))", arg=UPLOADED)
        p.evaluate("tpwc.setOffline('alice', false)")
        if ends == 'later':
            p.wait_for_function("tpwc.clients.get('bob').view.leaves.some((r) => r.text.includes('tpw-upload'))")
            p.evaluate('(url) => __up[0](url)', UPLOADED)
        for who in ['alice', 'bob']:
            p.wait_for_function("([who, url]) => tpwc.clients.get(who).view.leaves.some((r) => r.atom && r.text.includes(url))", arg=[who, UPLOADED])
        wait_converged(p)
        at = next(i for i, t in enumerate(before) if t.startswith('Move the')) + 1
        eq(texts_of(p, 'bob'), before[:at] + [f'![shot]({UPLOADED})'] + before[at:])


@test
def a_placeholder_a_peer_copied_becomes_the_image_too(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    paste_an_upload(p)
    select_the_image(p, 'bob')
    got = p.evaluate("""() => {
      const dt = new DataTransfer();
      tpwc.clients.get('bob').view.root.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
      window.__copy = { 'text/html': dt.getData('text/html'), 'text/plain': dt.getData('text/plain') };
      return window.__copy;
    }""")
    # Elsewhere the address means nothing, so there it is a name.
    eq(got['text/plain'].strip(), 'shot')
    assert '![' not in got['text/html'] and 'src=' not in got['text/html'], got['text/html']
    paste = """(at) => {
      const { view } = tpwc.clients.get('bob');
      const leaf = view.leaves.find((r) => r.text.startsWith(at));
      view.focus();
      view.setCaret(leaf.start + leaf.len);
      const clipboardData = new DataTransfer();
      for (const [type, text] of Object.entries(__copy)) clipboardData.setData(type, text);
      view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }"""
    p.evaluate(paste, 'Each ')
    wait_converged(p)
    eq(len(images(p)), 2)
    p.evaluate('(url) => __up[0](url)', UPLOADED)
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.every((r) => !r.text.includes('tpw-upload'))")
    eq(images(p), [f'![shot]({UPLOADED})'] * 2)
    # And when whoever uploaded it has gone.
    p.evaluate("tpwc.clients.get('alice').view.uploads.ended.clear()")
    p.evaluate(paste, 'Each ')
    eq(images(p), [f'![shot]({UPLOADED})'] * 3)


@test
def a_document_saved_during_an_upload_gets_rid_of_the_placeholder(ed):
    load(ed, 'one', '![shot](tpw-upload:abc12_3 =40)', 'two')
    ed.js('void Object.assign(tpw.view.uploads, { leaseMs: 300 })')
    # A change is enough to look, as opening it is.
    ed.caret('two', None)
    ed.type('!')
    ed.page.wait_for_function("tpw.view.leaves.length === 2")
    eq(ed.texts(), ['one', 'two!'])
    ed.press('Mod+z')
    eq(ed.texts(), ['one', 'two'], 'it was no edit of the user')


@test
def a_file_that_is_no_picture_is_refused_with_a_message(ed):
    ed.open()
    before = ed.texts()
    for name, kind, why in [('photo.heic', 'image/heic', 'photo.heic'), ('letter.pdf', 'application/pdf', 'letter.pdf'), ('broken.png', 'image/png', 'broken.png could not be read')]:
        for event in ('paste', 'drop'):
            ed.js("document.querySelectorAll('.tpw-toast').forEach((el) => (el.textContent = ''))")
            ed.caret('Type anywhere', None)
            ed.js("""(a) => {
              const dt = new DataTransfer();
              dt.items.add(new File([new Uint8Array([1, 2, 3])], a.name, { type: a.kind }));
              const root = document.getElementById('editor');
              const r = root.getBoundingClientRect();
              const init = { bubbles: true, cancelable: true };
              root.dispatchEvent(a.event === 'paste'
                ? new ClipboardEvent('paste', { ...init, clipboardData: dt })
                : new DragEvent('drop', { ...init, dataTransfer: dt, clientX: r.left + 100, clientY: r.top + 120 }));
            }""", {'name': name, 'kind': kind, 'event': event})
            ed.page.wait_for_function("(why) => [...document.querySelectorAll('.tpw-toast:not([hidden])')].some((el) => el.textContent.includes(why))", arg=why)
            eq(ed.texts(), before, f'{name} {event}')


if __name__ == '__main__':
    run()
