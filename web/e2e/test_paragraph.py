"""Line and paragraph spacing, list numbering, right-to-left paragraphs,
typography and the further block shortcuts, in the DOM view's demo."""
import io
import sys
import zipfile

from harness import test, eq, run
from test_clipboard import COPY, paste
from test_export import download
from test_formatting import attrs, fresh, kinds

HEBREW = 'שלום עולם 👋'

# [line height over font size, margin above, margin below, direction] per leaf.
LOOK = """() => tpw.view.leaves.map((l) => {
  const s = getComputedStyle(l.el);
  return [Math.round(parseFloat(s.lineHeight) / parseFloat(s.fontSize) * 100) / 100,
    parseFloat(s.marginTop), parseFloat(s.marginBottom), s.direction];
})"""

NUMBERS = "() => tpw.view.leaves.filter((l) => l.kind === 10).map((l) => l.el.value)"


def look(ed):
    return ed.js(LOOK)


def heights(ed):
    return [row[0] for row in look(ed)]


def numbers(ed):
    return ed.js(NUMBERS)


def press_button(ed, button):
    """Clicks a toolbar button, opening the overflow menu if it is in there."""
    target = ed.page.locator(f'#format-toolbar [data-cmd="{button}"]')
    if not target.is_visible():
        ed.page.click('#format-toolbar [data-cmd="more"]')
    target.click()


def menu(ed, button, choice):
    press_button(ed, button)
    ed.page.click(f'.tpw-tb-menu:visible [data-choice="{choice}"]')


def item_menu(ed, text, action, value=None, nth=0):
    """Right-clicks the item starting with `text` and picks `action`."""
    ed.page.locator('#editor li', has_text=text).nth(nth).click(button='right', position={'x': 20, 'y': 8})
    ed.page.click(f'.tpw-table-menu [data-action="{action}"]')
    if value is not None:
        ed.page.fill('.tpw-table-menu input', str(value))
        ed.page.press('.tpw-table-menu input', 'Enter')


def docx_part(ed, name='word/document.xml'):
    _, data = download(ed, 'Export as Word (.docx)')
    return zipfile.ZipFile(io.BytesIO(data)).read(name).decode()


def markdown(ed):
    _, data = download(ed, 'Export as Markdown (.md)')
    return data.decode()


def html(ed):
    _, data = download(ed, 'Export as HTML (.html)')
    return data.decode()


@test
def double_spacing_changes_the_selected_paragraphs_only(ed):
    fresh(ed, [[0, 'one'], [0, 'two 👋'], [0, 'three']])
    before = heights(ed)
    ed.select(ed.leaf('one')['start'], ed.leaf('two')['start'] + 2)
    menu(ed, 'line-spacing', 'spacing-double')
    eq(heights(ed), [2, 2, before[2]])
    assert 'line-height:2' in html(ed)
    xml = docx_part(ed)
    eq(xml.count('<w:spacing w:line="480" w:lineRule="auto"/>'), 2)
    ed.press('Mod+z')
    eq(heights(ed), before, 'one undo step')


@test
def the_spacing_keys_and_the_new_paragraph(ed):
    fresh(ed, [[0, 'one'], [0, 'two']])
    ed.caret('one', None)
    ed.press('Mod+2')
    eq(heights(ed)[0], 2)
    ed.press('Mod+5')
    eq(heights(ed)[0], 1.5)
    ed.press('Mod+1')
    eq(heights(ed)[0], 1)
    ed.press('Enter')
    ed.type('more')
    eq(heights(ed)[:2], [1, 1], 'Enter keeps the spacing')
    menu(ed, 'line-spacing', 'spacing-default')
    eq(heights(ed)[1], 1.55)


@test
def space_before_and_after_a_paragraph_is_added_and_removed(ed):
    fresh(ed, [[0, 'one'], [0, 'two'], [1, 'Head']])
    ed.caret('two')
    plain = look(ed)[1]
    menu(ed, 'line-spacing', 'space-before')
    eq(look(ed)[1][1:3], [16, plain[2]], '12pt above')
    menu(ed, 'line-spacing', 'space-after')
    eq(look(ed)[1][2], 0, 'the space paragraphs have by default goes')
    menu(ed, 'line-spacing', 'space-after')
    eq(look(ed)[1][2], plain[2])
    ed.caret('Head')
    menu(ed, 'line-spacing', 'space-before')
    eq(look(ed)[2][1], 0, "a heading's own space goes too")


@test
def pasted_spacing_is_kept(ed):
    fresh(ed, [[0, '']])
    paste(ed, '<p style="line-height:2;margin-top:12pt;margin-bottom:0pt">spaced out</p><p>plain</p>')
    eq(look(ed)[0][:2], [2, 16])
    eq(heights(ed)[1], 1.55)
    assert 'line-height:2;margin-top:12pt' in html(ed)


@test
def numbering_goes_on_past_text_between_the_items(ed):
    fresh(ed, [[10, 'one'], [10, 'two'], [10, 'three']])
    ed.caret('two', None)
    ed.press('Enter')
    ed.press('Enter')
    ed.type('note')
    eq(numbers(ed), [1, 2, 3])
    item_menu(ed, 'three', 'restart-numbering')
    eq(numbers(ed), [1, 2, 1])
    item_menu(ed, 'three', 'continue-numbering')
    eq(numbers(ed), [1, 2, 3])
    item_menu(ed, 'three', 'start-at', 7)
    eq(numbers(ed), [1, 2, 7])
    assert '7. three' in markdown(ed)
    assert '<ol start="7">' in html(ed)
    ed.press('Mod+z')
    eq(numbers(ed), [1, 2, 3], 'one undo step')


@test
def the_numbering_menu_opens_from_the_keyboard_and_not_when_read_only(ed):
    fresh(ed, [[10, 'one'], [10, 'two']])
    ed.caret('two')
    ed.press('Shift+F10')
    eq(ed.js('document.activeElement.dataset.action'), 'restart-numbering')
    ed.press('Enter')
    eq(numbers(ed), [1, 1])
    ed.js('tpw.view.setReadOnly(true)')
    ed.page.locator('#editor li', has_text='two').click(button='right')
    eq(ed.page.locator('.tpw-table-menu:visible').count(), 0)


@test
def a_typed_number_and_a_pasted_one_start_there(ed):
    fresh(ed, [[0, '']])
    ed.type('5. five')
    eq([kinds(ed), numbers(ed)], [[10], [5]])
    ed.press('Enter')
    ed.type('six')
    eq(numbers(ed), [5, 6])
    md = markdown(ed)
    assert md.startswith('5. five\n6. six'), md
    fresh(ed, [[0, '']])
    paste(ed, '<ol start="5"><li>a</li><li>b</li></ol>')
    eq(numbers(ed), [5, 6])
    ed.select(ed.leaf('a')['start'], ed.leaf('b')['start'] + 1)
    out = ed.js(COPY)
    assert '<ol start="5">' in out['html'], out['html']
    assert '<w:startOverride w:val="5"/>' in docx_part(ed, 'word/numbering.xml')


@test(backends=['wasm'])  # the mock's setBlockKind makes no undo entry
def backspace_right_after_a_typed_number_gives_the_text_back(ed):
    fresh(ed, [[0, '']])
    ed.type('5. ')
    ed.press('Backspace')
    eq([kinds(ed), ed.texts()], [[0], ['5. ']])


@test(backends=['wasm'])  # a mock cell has no kind of its own
def lists_in_table_cells_are_restarted_and_continued(ed):
    fresh(ed, [[10, 'outer'], [0, '']])
    ed.caret('outer', None)
    ed.js('tpw.editor.insertTable(tpw.view.sel.head, 1, 1, 0, Date.now()); tpw.view.refresh()')
    ed.js("""() => {
      const cell = () => tpw.view.index.rowsBetween(0, tpw.editor.blockCount()).filter((r) => r.leaf && r.depth);
      const e = tpw.editor;
      e.applyEdit(cell()[0].start, cell()[0].start, 'a\\nbetween\\nb', 0, 0);
      for (const i of [0, 2]) e.setBlockKind(cell()[i].start, cell()[i].start, 10, 0, 0);
      tpw.view.refresh();
    }""")
    eq(numbers(ed), [1, 1, 1], 'a cell counts on its own')
    item_menu(ed, 'b', 'continue-numbering')
    eq(numbers(ed), [1, 1, 2])
    item_menu(ed, 'b', 'start-at', 4)
    eq(numbers(ed), [1, 1, 4])
    out = html(ed)
    assert '<ol start="4">' in out, out
    assert '4. b' in markdown(ed)
    assert '<w:startOverride w:val="4"/>' in docx_part(ed, 'word/numbering.xml')
    item_menu(ed, 'b', 'restart-numbering')
    eq(numbers(ed), [1, 1, 1])


@test
def a_list_drawn_from_its_middle_is_numbered_as_a_whole(ed):
    ed.open()
    ed.js("""async () => {
      const v = tpw.view, e = tpw.editor;
      const { fetchRows } = await import('/src/dom/model.js');
      const lines = Array.from({ length: 3000 }, (_, i) => (i % 500 === 499 ? 'note' : `line ${i} `));
      e.load(lines.join('\\n'), 0);
      const at = (i) => fetchRows(e, i, i + 1)[0].start;
      for (let i = 0; i < 3000; i++) if (i % 500 !== 499) e.setBlockKind(at(i), at(i), 10, 0, 0);
      // Every run after a note goes on from the one before, one restarts.
      for (let i = 500; i < 3000; i += 500) e.setBlockAttr(at(i), at(i), 'start', i === 1500 ? '10' : 'continue', 0, 0);
      v.refresh();
      v.setSelection(v.leaves[0].start);
      window.wait = (k = 6) => new Promise((r) => { const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); });
    }""")
    # Items number 1 to 1497 up to line 1499, then on from 10.
    wrong = """async (top) => {
      const S = document.getElementById('scroller');
      S.scrollTop = top * S.scrollHeight;
      await wait(20);
      const want = (i) => (i < 1500 ? i + 1 - Math.floor(i / 500) : 10 + (i - 1500) - (Math.floor(i / 500) - 3));
      const drawn = tpw.view.leaves.filter((l) => l.kind === 10);
      return [drawn.length > 10, drawn.filter((l) => l.el.value !== want(l.idx)).map((l) => [l.idx, l.el.value, want(l.idx)]).slice(0, 3)];
    }"""
    assert ed.js('Boolean(tpw.view._heights)'), 'virtualized'
    for place in (0.1, 0.34, 0.5, 0.67, 0.9, 0.2):
        eq(ed.js(wrong, place), [True, []], f'at {place}')
    # Someone else restarts an item out of the window.
    ed.js(wrong, 0.8)
    seen = ed.js("""async () => {
      const { fetchRows } = await import('/src/dom/model.js');
      // The block with the caret stays drawn at the top, so look from the end.
      const first = tpw.view.leaves.filter((l) => l.kind === 10).at(-1);
      // An item out of the window, two notes and more above it.
      let target = first.idx - 700;
      if (target % 500 === 499) target -= 1;
      tpw.view.applyUntracked((e) => {
        const at = fetchRows(e, target, target + 1)[0].start;
        e.setBlockAttr(at, at, 'start', '9000', 2, Date.now());
      });
      await wait(10);
      const now = tpw.view.leaves.find((l) => l.idx === first.idx);
      return [target, first.idx, now.el.value];
    }""")
    target, first, value = seen
    assert target > 1500, seen
    notes = sum(1 for i in range(target, first) if i % 500 == 499)
    eq(value, 9000 + first - target - notes)


@test
def start_at_lands_on_its_item_after_someone_else_edited(ed):
    fresh(ed, [[10, 'one 👋'], [10, 'two'], [10, 'three']])
    ed.page.locator('#editor li', has_text='two').click(button='right', position={'x': 20, 'y': 8})
    ed.page.click('.tpw-table-menu [data-action="start-at"]')
    ed.page.fill('.tpw-table-menu input', '7')
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(0, 0, 'zero 👋\\n', 2, Date.now()))")
    ed.page.press('.tpw-table-menu input', 'Enter')
    eq([ed.texts(), numbers(ed)], [['zero 👋', 'one 👋', 'two', 'three'], [1, 2, 7, 8]])


@test
def spacing_stays_in_the_selected_cells_and_read_only_is_left_alone(ed):
    fresh(ed, [[0, 'above'], [0, '']])
    ed.caret('above', None)
    ed.js('tpw.editor.insertTable(tpw.view.sel.head, 2, 2, 0, Date.now()); tpw.view.refresh()')
    cells = ed.page.locator('#editor td')
    for i, word in enumerate(('aa', 'bb', 'cc', 'dd')):
        cells.nth(i).click()
        ed.type(word)
    cells.nth(0).click()
    cells.nth(2).click(modifiers=['Shift'])
    ed.press('Mod+2')
    spaced = "() => tpw.view.leaves.filter((l) => l.depth).map((l) => l.attrs.lineheight ?? null)"
    eq(ed.js(spaced), ['2', None, '2', None])
    ed.js('tpw.view.setReadOnly(true)')
    ed.press('Mod+1')
    eq(ed.js(spaced), ['2', None, '2', None])


@test
def a_hebrew_paragraph_reads_from_the_right(ed):
    fresh(ed, [[0, 'left to right'], [0, HEBREW], [9, HEBREW], [14, HEBREW]])
    eq([row[3] for row in look(ed)], ['ltr', 'rtl', 'rtl', 'rtl'])
    edges = ed.js("""() => tpw.view.leaves.map((l) => {
      const r = document.createRange();
      r.selectNodeContents(l.el);
      const text = r.getBoundingClientRect();
      const box = l.el.getBoundingClientRect();
      return [Math.round(text.left - box.left), Math.round(box.right - text.right)];
    })""")
    eq(edges[0][0], 0, 'left to right starts at the left')
    eq(edges[1][1], 0, 'Hebrew ends at the right edge')
    assert edges[1][0] > 50, edges
    eq(ed.js("tpw.view.leaves.slice(2).map((l) => l.el.parentNode.dir)"), ['rtl', 'rtl'], 'lists take their side')
    # The checkbox is on the right, and a press there ticks it.
    box = ed.page.locator('#editor li[data-kind="14"]').bounding_box()
    ed.page.mouse.click(box['x'] + box['width'] - 8, box['y'] + 10)
    eq(attrs(ed, 3).get('checked'), 'true')
    # The toolbar shows the side the text is on.
    ed.caret(HEBREW)
    eq(ed.js('document.querySelector(\'#format-toolbar [data-cmd="align-right"]\').getAttribute("aria-pressed")'), 'true')
    ed.page.click('#format-toolbar [data-cmd="align-left"]')
    eq(ed.js('getComputedStyle(tpw.view.leaves[1].el).textAlign'), 'left')


@test
def a_new_line_after_a_hebrew_one_starts_at_the_right(ed):
    """A line has no direction of its own until it has a letter. It takes that
    of the line before it, or every Enter would send the caret, and in a list
    the bullet, to the left edge until the first letter came."""
    fresh(ed, [[0, 'left to right'], [0, HEBREW], [9, HEBREW], [0, 'end']])
    dirs = lambda: [row[3] for row in look(ed)]
    ed.caret(HEBREW, None)
    ed.press('Enter')
    eq(dirs()[:3], ['ltr', 'rtl', 'rtl'], 'the new line')
    ed.press('Enter')
    eq(dirs()[:4], ['ltr', 'rtl', 'rtl', 'rtl'], 'and the one after it')
    # The toolbar goes by what is on screen, and so does its button.
    pressed = lambda side: ed.js(f'document.querySelector(\'#format-toolbar [data-cmd="align-{side}"]\').getAttribute("aria-pressed")')
    eq([pressed('right'), pressed('left')], ['true', 'false'])
    ed.page.click('#format-toolbar [data-cmd="align-left"]')
    eq(ed.js('getComputedStyle(tpw.view.leaves[3].el).textAlign'), 'left')
    ed.press('Mod+z')
    ed.type('2024 ')
    eq(dirs()[3], 'rtl', 'a number is no letter')
    ed.type('a')
    eq(dirs()[3], 'ltr', 'a Latin letter is one')
    ed.press('Backspace')
    eq(dirs()[3], 'rtl')
    ed.caret(HEBREW, None, nth=1)
    ed.press('Enter')
    item = ed.js("""(() => {
      const l = tpw.view._leafRowAt(tpw.view.sel.head);
      return [l.kind, l.text, getComputedStyle(l.el).direction, l.el.parentNode.dir];
    })()""")
    eq(item, [9, '', 'rtl', 'rtl'], 'a new item has its bullet on the right')
    ed.caret('left to right', None)
    ed.press('Enter')
    eq(dirs()[:2], ['ltr', 'ltr'], 'after a line from the left, a line from the left')
    # A line somebody gave a direction keeps it, and gives it on.
    ed.js("tpw.view.applyUntracked((e, ctx) => e.setBlockAttr(tpw.view.sel.head, tpw.view.sel.head, 'dir', 'rtl', ctx.author, ctx.now()))")
    ed.press('Enter')
    eq(dirs()[:3], ['ltr', 'rtl', 'rtl'])


@test
def an_empty_line_drawn_from_the_right_is_left_both_ways(ed):
    """Beside a formula the view moves the caret itself, forward for Right.
    On a line drawn from the right Right is back, as on the Hebrew line above
    it, so one of the two arrows has to lead back up there."""
    fresh(ed, [[0, HEBREW], [0, ''], [0, '$$x^2$$'], [0, 'end']])
    above, empty, formula = ed.js('tpw.view.leaves.slice(0, 3).map((l) => [l.start, l.start + l.len, getComputedStyle(l.el).direction, Boolean(l.atom)])')
    eq([above[2], empty[2], formula[3]], ['rtl', 'rtl', True])

    def after(key):
        ed.select(empty[0], empty[0])
        ed.press(key)
        return ed.sel()['head']
    eq(after('ArrowRight'), above[1], 'Right is back: to the end of the line above')
    eq(after('ArrowLeft') > empty[0], True, 'Left is on')
    word = 'Alt' if sys.platform == 'darwin' else 'Control'
    eq(after(f'{word}+ArrowRight') <= above[1], True, 'and so is Right by a word')


@test
def a_direction_is_picked_copied_and_exported(ed):
    fresh(ed, [[0, 'abc 123'], [0, '']])
    ed.caret('abc')
    menu(ed, 'text-direction', 'direction-rtl')
    eq(look(ed)[0][3], 'rtl')
    ed.select(ed.leaf('abc')['start'], ed.leaf('abc')['start'] + 7)
    ed.press('Mod+a')
    copied = ed.js(COPY)['html']
    assert 'dir="rtl"' in copied, copied
    assert 'dir="rtl"' in html(ed)
    assert '<w:bidi/>' in docx_part(ed)
    fresh(ed, [[0, '']])
    paste(ed, copied)
    eq([attrs(ed, 0).get('dir'), look(ed)[0][3]], ['rtl', 'rtl'])
    fresh(ed, [[0, '']])
    paste(ed, '<p dir="rtl">from elsewhere</p><p>plain</p>')
    eq([attrs(ed, 0).get('dir'), attrs(ed, 1).get('dir')], ['rtl', None])
    menu(ed, 'text-direction', 'direction-auto')


@test
def typing_gives_curly_quotes_dashes_and_fractions(ed):
    fresh(ed, [[0, '']])
    ed.type('"Don\'t" -- wait... (c) 1/2 ')
    eq(ed.texts(), ['“Don’t” – wait… © ½ '])


@test
def backspace_right_after_a_replacement_gives_the_typed_characters_back(ed):
    fresh(ed, [[0, '']])
    ed.type('a --')
    eq(ed.texts(), ['a –'])
    ed.press('Backspace')
    eq(ed.texts(), ['a --'])
    ed.type('"')
    ed.press('Backspace')
    eq(ed.texts(), ['a --"'])


@test
def typography_stays_out_of_code_and_can_be_turned_off(ed):
    fresh(ed, [[8, '']])
    ed.type('"x" -- ...')
    eq(ed.texts(), ['"x" -- ...'])
    fresh(ed, [[0, '']])
    ed.type('`a -- "b"` "c"')
    eq(ed.texts(), ['a -- "b" “c”'])
    press_button(ed, 'typography')
    eq(ed.js('document.querySelector(\'#format-toolbar [data-cmd="typography"]\').getAttribute("aria-pressed")'), 'false')
    ed.type(' "d" --')
    eq(ed.texts(), ['a -- "b" “c” "d" --'])


@test
def further_shortcuts_make_blocks_and_marks(ed):
    for typed, kind in (('1) ', 10), ('+ ', 9), ('#### ', 4), ('###### ', 6), ('```', 8)):
        fresh(ed, [[0, '']])
        ed.type(typed + 'x')
        eq([kinds(ed), ed.texts()], [[kind], ['x']], typed)
    fresh(ed, [[0, '']])
    ed.type('~~no~~ _it_ __bo__ ')
    eq(ed.texts(), ['no it bo '])
    eq(ed.js("[...document.querySelectorAll('#editor s, #editor em, #editor strong')].map((e) => [e.tagName, e.textContent])"),
       [['S', 'no'], ['EM', 'it'], ['STRONG', 'bo']])


if __name__ == '__main__':
    run()
