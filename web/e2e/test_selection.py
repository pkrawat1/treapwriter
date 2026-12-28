"""Requirement 4: native selection movement, mapped to and from the model."""
from harness import test, eq, run, MOD
import sys

from test_formatting import fresh

MAC = sys.platform == 'darwin'
WORD = 'Alt' if MAC else 'Control'


@test
def arrows_move_across_blocks(ed):
    ed.open()
    a = ed.leaf('Bullets')
    b = ed.leaf('Enter continues')
    ed.caret('Bullets', None)
    ed.press('ArrowRight')
    eq(ed.sel()['head'], b['start'], 'ArrowRight at a block end lands at the next block start')
    ed.press('ArrowLeft')
    eq(ed.sel()['head'], a['start'] + a['len'])
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowRight')
    eq(ed.sel(), {'anchor': a['start'] + a['len'], 'head': b['start'] + 1})
    ed.type('|')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list|nter continues the list, Enter on an empty item leaves it')


@test
def home_end_and_word_jumps(ed):
    ed.open()
    a = ed.leaf('Bullets')
    ed.caret('Bullets', 3)
    ed.press('Meta+ArrowRight' if MAC else 'End')
    eq(ed.sel()['head'], a['start'] + a['len'])
    ed.press('Meta+ArrowLeft' if MAC else 'Home')
    eq(ed.sel()['head'], a['start'])
    ed.press(f'{WORD}+ArrowRight')
    eq(ed.sel()['head'], a['start'] + 7)
    ed.press(f'{WORD}+Shift+ArrowRight')
    eq(ed.sel(), {'anchor': a['start'] + 7, 'head': a['start'] + 13})


@test
def up_down_between_blocks(ed):
    ed.open()
    a = ed.leaf('Bullets')
    b = ed.leaf('Enter continues')
    ed.caret('Bullets', 3)
    ed.press('ArrowDown')
    head = ed.sel()['head']
    assert b['start'] <= head <= b['start'] + 6, (head, b)
    ed.press('ArrowUp')
    assert a['start'] <= ed.sel()['head'] <= a['start'] + 6


@test
def double_and_triple_click(ed):
    ed.open()
    a = ed.leaf('Bullets')
    box = ed.js("""(() => {
      const t = document.querySelector('#editor ul > li').firstChild;
      const r = document.createRange();
      r.setStart(t, 9); r.setEnd(t, 10);
      const b = r.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    })()""")
    ed.page.mouse.dblclick(box['x'], box['y'])
    s = ed.sel()
    eq((min(s['anchor'], s['head']) - a['start'], max(s['anchor'], s['head']) - a['start']), (8, 13), 'double click selects "group"')
    ed.page.mouse.click(box['x'], box['y'], click_count=3)
    s = ed.sel()
    lo, hi = min(s['anchor'], s['head']), max(s['anchor'], s['head'])
    eq(lo, a['start'])
    assert hi >= a['start'] + a['len'], 'triple click covers the whole block'
    ed.type('X')
    assert 'X' in ed.texts(), ed.texts()


@test
def a_fourth_click_still_selects_only_the_paragraph(ed):
    """Whoever clicks once more than three times must not get the start of the
    next block selected along: typing would join the two, in the kind of the
    second."""
    ed.open()
    a = ed.leaf('This page edits')
    n = len(ed.leaves())
    box = ed.js("""(() => {
      const el = tpw.view.leaves.find((r) => r.text.startsWith('This page edits')).el;
      const r = document.createRange();
      r.setStart(el.firstChild, 6); r.setEnd(el.firstChild, 7);
      const b = r.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    })()""")
    for clicks in (4, 5):
        ed.page.mouse.click(box['x'], box['y'], click_count=clicks)
        s = ed.sel()
        eq((min(s['anchor'], s['head']), max(s['anchor'], s['head'])), (a['start'], a['start'] + a['len']), f'{clicks} clicks')
    ed.type('X')
    eq(ed.leaves()[1:3], [[0, 'X', 0], [2, 'Lists', 0]], 'the heading below is still a heading of its own')
    eq(len(ed.leaves()), n)


@test
def click_maps_to_model(ed):
    ed.open()
    a = ed.leaf('Bullets')
    box = ed.js("""(() => {
      const t = document.querySelector('#editor ul > li').firstChild;
      const r = document.createRange();
      r.setStart(t, 3); r.setEnd(t, 3);
      const b = r.getBoundingClientRect();
      return { x: b.x, y: b.y + b.height / 2 };
    })()""")
    ed.page.mouse.click(box['x'], box['y'])
    eq(ed.sel()['head'], a['start'] + 3)


@test
def selection_restored_after_render(ed):
    ed.open()
    ed.caret('Numbered', 4)
    before = ed.sel()
    ed.js("""(() => {
      const r = tpw.view.leaves.find((x) => x.text.startsWith('Bullets'));
      tpw.editor.applyEdit(r.start, r.start, 'remote ', 2, Date.now(), -1);
      tpw.view.refresh();
    })()""")
    # The core moves the local caret with the remote insert before it.
    sel = ed.sel()
    eq(ed.dom_sel(), sel, 'the DOM selection shows the model selection after a render')


@test
def mapping_in_table_cells(ed):
    ed.open()
    role = ed.leaf('Role')
    ed.caret('Name', None)
    ed.press('ArrowRight')
    eq(ed.sel()['head'], role['start'], 'ArrowRight from one cell end enters the next cell')
    ed.press('Shift+End' if not MAC else 'Shift+Meta+ArrowRight')
    eq(ed.sel(), {'anchor': role['start'], 'head': role['start'] + 4})
    ed.type('Job')
    eq(ed.leaf('Job')['text'], 'Job')
    eq(ed.js("document.querySelectorAll('#editor table td')[1].textContent"), 'Job')
    # A DOM point at a cell boundary maps into the cell's paragraph.
    pos = ed.js("""(() => {
      const td = document.querySelectorAll('#editor table td')[2];
      return tpw.view.domToPos(td, 0);
    })()""")
    eq(pos, ed.leaf('Notes')['start'])


@test
def mapping_next_to_atoms(ed):
    ed.open()
    info = ed.js("""(() => {
      const atom = document.querySelector('#editor [data-tpw-atom="math"]');
      const p = atom.parentNode;
      const row = p.tpwRow;
      return {
        start: row.start, len: row.len,
        before: tpw.view.domToPos(p, 0),
        after: tpw.view.domToPos(p, 1),
        inside: tpw.view.domToPos(atom.firstChild, 0),
      };
    })()""")
    eq(info['before'], info['start'])
    eq(info['after'], info['start'] + info['len'])
    eq(info['inside'], info['start'] + info['len'], 'a point inside an atom snaps after it')
    # Arrowing past an atom never lands inside it.
    ed.caret('$$', 0)
    ed.press('ArrowRight')
    h = ed.sel()['head']
    assert h <= info['start'] or h >= info['start'] + info['len'], (h, info)
    # Typing next to an atom starts a new paragraph instead of editing it.
    ed.caret('$$', None)
    ed.type('z')
    eq(ed.leaf('$$')['len'], info['len'])
    assert 'z' in ed.texts()


@test
def select_all_and_delete(ed):
    ed.open()
    ed.caret('Bullets', 0)
    ed.press('Mod+a')
    ed.press('Backspace')
    texts = ed.texts()
    assert len(texts) <= 2 and all(t == '' for t in texts), texts
    ed.type('fresh')
    eq(ed.texts()[0], 'fresh')


@test
def clicking_an_image_or_formula_selects_it(ed):
    ed.open()
    # These run after the view's own handlers and see what those wrote.
    ed.js("""['copy', 'cut'].forEach((t) => document.addEventListener(t, (e) => {
      window.clip = { text: e.clipboardData.getData('text/plain') };
    }))""")
    selected = "[...document.querySelectorAll('.tpw-atom-selected')].map((n) => n.dataset.tpwAtom)"
    original = ed.texts()
    for kind, prefix in [('image', '!['), ('math', '$$')]:
        ed.caret('This page', 5)
        ed.page.click(f'#editor [data-tpw-atom="{kind}"]')
        atom = ed.leaf(prefix)
        whole = {'anchor': atom['start'], 'head': atom['start'] + atom['len']}
        eq(ed.sel(), whole)
        eq(ed.js(selected), [kind])
        eq(ed.js('document.activeElement.id'), 'editor')
        ed.press('Mod+c')
        eq(ed.js('window.clip.text'), atom['text'])
        # A click in the text drops it again.
        ed.page.click('#editor h1')
        ed.page.wait_for_function("!document.querySelector('.tpw-atom-selected')", timeout=2000)
        for key in ('Backspace', 'Delete', 'Mod+x'):
            ed.page.click(f'#editor [data-tpw-atom="{kind}"]')
            ed.press(key)
            expected = ['' if t == atom['text'] else t for t in original]
            eq(ed.texts(), expected, key)
            eq(ed.js(selected), [], 'nothing left to outline')
            ed.press('Mod+z')
            eq(ed.texts(), original)
            eq(ed.sel(), whole, 'undo selects it again')
            eq(ed.js(selected), [kind])
        # An arrow key lets go of it.
        ed.press('ArrowLeft')
        ed.page.wait_for_function("!document.querySelector('.tpw-atom-selected')", timeout=2000)
    # Shift+click extends the selection up to it, as for text.
    top = ed.leaf('This page')['start']
    ed.caret('This page', 0)
    ed.page.click('#editor [data-tpw-atom="image"]', modifiers=['Shift'])
    eq(ed.sel()['anchor'], top)
    eq(ed.js(selected), [])


@test
def arrows_stop_at_a_formula_and_an_image(ed):
    """Each browser passes over them its own way, so the view moves here."""
    ed.open()
    atoms = ed.js("tpw.view.leaves.filter((r) => r.atom).map((r) => [r.start, r.start + r.len])")
    formula, image = atoms
    after = ed.leaf('const')['start']
    before = ed.js('(p) => { const l = tpw.view.index.prevLeaf(tpw.view.index.leafAt(p)); return l.start + l.len; }', formula[0])

    def walk(key, start, n):
        ed.select(start, start)
        out = []
        for _ in range(n):
            ed.press(key)
            out.append(ed.sel()['head'])
        return out
    stops = [*formula, *image]
    eq(walk('ArrowRight', before, 5), [*stops, after])
    eq(walk('ArrowLeft', after, 5), [*reversed(stops), before])
    eq(walk('Shift+ArrowRight', before, 5), [*stops, after])
    eq(ed.sel()['anchor'], before)
    eq(walk('Shift+ArrowLeft', after, 5), [*reversed(stops), before])
    eq(walk('ArrowDown', before, 3)[:2], [formula[0], image[0]])
    ed.select(after + 6, after + 6)
    up = walk('ArrowUp', after + 6, 2)
    eq(up, [image[0], formula[0]])


@test
def arrows_go_past_a_formula_the_way_the_hebrew_around_it_reads(ed):
    """Left is on in Hebrew. At the formula it led back, so nobody got past it
    in Chrome, and Firefox never stopped there."""
    hebrew = 'שלום עולם'
    fresh(ed, [[0, hebrew], [0, '$$x^2$$'], [0, '$$y$$'], [0, ''], [0, hebrew]])
    rows = ed.js('tpw.view.leaves.map((l) => [l.start, l.start + l.len])')
    (top, over), one, two, (empty, _), (below, _) = rows
    stops = [over, *one, *two, empty, below]

    def walk(key, start, n=len(stops) - 1):
        ed.select(start, start)
        out = [start]
        for _ in range(n):
            ed.press(key)
            out.append(ed.sel()['head'])
        return out
    word = 'Alt' if sys.platform == 'darwin' else 'Control'
    eq(walk('ArrowLeft', over), stops)
    eq(walk('ArrowRight', below), stops[::-1])
    eq(walk(f'{word}+ArrowLeft', over, 5), stops[:6])
    eq(walk(f'{word}+ArrowRight', below, 5), stops[::-1][:6])
    # Firefox extends a selection in the order of the text in Hebrew too.
    ed.select(over - 2, over - 2)
    ed.press('Shift+ArrowLeft')
    on, back = ('ArrowLeft', 'ArrowRight') if ed.sel()['head'] > over - 2 else ('ArrowRight', 'ArrowLeft')
    eq(walk(f'Shift+{on}', over), stops)
    eq(walk(f'Shift+{back}', below), stops[::-1])
    # At the top of the text a formula goes by the line under it, and the arrow
    # that leads nowhere stands still.
    fresh(ed, [[0, '$$x^2$$'], [0, hebrew]])
    (start, end), (text, _) = ed.js('tpw.view.leaves.map((l) => [l.start, l.start + l.len])')
    eq(walk('ArrowRight', text, 4), [text, end, start, start, start])
    eq(walk('ArrowLeft', start, 2), [start, end, text])


@test
def an_arrow_stops_at_a_formula_below_a_line_of_two_directions(ed):
    """Firefox leaves such a line in the middle of its text, which is where it
    is drawn at the edge, and went past the formula."""
    for text, on, back in (('abc שלום', 'ArrowRight', 'ArrowLeft'), ('שלום abc', 'ArrowLeft', 'ArrowRight')):
        fresh(ed, [[0, text], [0, '$$x^2$$'], [0, text]])
        (top, _), formula, (below, _) = ed.js('tpw.view.leaves.map((l) => [l.start, l.start + l.len])')
        for key, start, stops in ((on, top, [*formula, below]), (back, below, [*formula[::-1]])):
            ed.select(start, start)
            out = []
            for _ in range(len(text) + 4):
                ed.press(key)
                out.append(ed.sel()['head'])
            at = out.index(stops[0])
            eq(out[at:at + len(stops)], stops, key)


@test
def shift_and_an_arrow_go_on_from_an_empty_last_line(ed):
    """The line after a line break at the end of a paragraph is empty, and
    Firefox knew two places on it."""
    for bold in (False, True):
        fresh(ed, [[0, 'one'], [0, 'two']])
        if bold:
            at = ed.leaf('one')['start']
            ed.select(at, at + 3)
            ed.press('Mod+b')
        ed.caret('one', None)
        ed.press('Shift+Enter')
        end = ed.sel()['head']
        two = ed.leaf('two')['start']
        ed.press('Shift+ArrowRight')
        eq(ed.sel(), {'anchor': end, 'head': two}, f'to the next paragraph, bold {bold}')
        ed.press('Shift+ArrowLeft')
        eq(ed.sel(), {'anchor': end, 'head': end})
        ed.select(end, end)
        ed.press('Shift+ArrowDown')
        assert ed.sel()['head'] > end, f'Shift+Down stood still, bold {bold}'
        # The caret there takes text as before.
        ed.select(end, end)
        ed.type('x')
        eq(ed.texts(), ['one\u2028x', 'two'])


@test
def shift_and_an_arrow_never_stands_still_at_a_table_edge(ed):
    ed.open()
    ed.caret('A quote', None)
    seen = []
    for _ in range(8):
        ed.press('Shift+ArrowRight')
        seen.append(ed.sel()['head'])
    eq(len(set(seen)), 8, seen)


if __name__ == '__main__':
    run()
