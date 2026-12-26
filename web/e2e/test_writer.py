"""Pieces of work as a writer does them, by mouse and keys only. Each test
holds a fault that showed itself in such a run and in no test of one feature.
"""
import base64

from harness import test, eq, run, FIREFOX, MOD
from test_images import png


def point(ed, text, off=0):
    """The screen point before the character `off` into the first sight of
    `text`, scrolled to with the wheel if it is out of sight."""
    for _ in range(40):
        x, y, top, bottom = ed.js("""([text, off]) => {
          const walk = document.createTreeWalker(wg.view.root, NodeFilter.SHOW_TEXT);
          for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            const i = n.data.indexOf(text);
            if (i < 0) continue;
            const r = document.createRange();
            r.setStart(n, i + off);
            r.setEnd(n, i + off + 1);
            const b = r.getBoundingClientRect(), s = wg.view.scroller.getBoundingClientRect();
            return [b.left + 0.5, b.top + b.height / 2, Math.max(0, s.top), Math.min(innerHeight, s.bottom)];
          }
          throw new Error(`no ${text} on the page`);
        }""", [text, off])
        if top + 15 <= y <= bottom - 15:
            return [x, y]
        ed.page.mouse.move(x, (top + bottom) / 2)
        ed.page.mouse.wheel(0, y - (top + bottom) / 2)
        ed.page.wait_for_timeout(100)
    raise AssertionError(f'{text!r} does not come into view')


def click(ed, text, off=0):
    ed.page.mouse.click(*point(ed, text, off))


def sweep(ed, a, b):
    """Selects by dragging from one point to the other."""
    m = ed.page.mouse
    m.move(*a)
    m.down()
    m.move(a[0] + 8, a[1] + 2, steps=2)
    m.move(*b, steps=5)
    m.up()


def write(ed, *lines):
    """Starts over with `lines` typed on an empty page."""
    ed.open()
    click(ed, 'This page')
    ed.press('Mod+a')
    ed.press('Delete')
    ed.press('Mod+Alt+0')
    for i, line in enumerate(lines):
        if i:
            ed.press('Enter')
        ed.type(line)
    eq(len(ed.texts()), len(lines))


@test
def up_to_a_picture_from_the_line_below_and_typing_keeps_the_picture(ed):
    write(ed, 'above', '')
    ed.page.click('#format-toolbar button[title="More"]')
    ed.page.click('button[title="Insert image"]')
    with ed.page.expect_file_chooser() as chooser:
        ed.page.click('text=Upload from computer')
    # A picture's source is long, and the fault began past a thousand letters.
    chooser.value.set_files([{'name': 'river.png', 'mimeType': 'image/png', 'buffer': base64.b64decode(png(1200, 900))}])
    ed.page.wait_for_function("document.querySelector('#editor img')?.naturalWidth === 1200")
    ed.type('caption')
    click(ed, 'caption', 2)
    picture = next(t for t in ed.texts() if t.startswith('!['))
    assert len(picture) > 2000, len(picture)
    ed.press('ArrowUp')
    ed.type('Z')
    eq(ed.texts(), ['above', 'Z', picture, 'caption'])


@test
def words_typed_over_several_paragraphs_go_with_one_undo(ed):
    for mode in ('edit', 'suggest'):
        write(ed, 'first paragraph', '# A heading', 'second paragraph', '- an item', 'another item')
        if mode == 'suggest':
            ed.page.select_option('[data-cmd="mode"]', 'suggest')
        before = ed.leaves()
        for a, b in ((('first', 2), ('second', 3)), (('A heading', 2), ('second', 3)), (('an item', 1), ('another', 3)), (('second', 0), ('another', 3))):
            # A new burst of typing, so that it joins nothing before it.
            ed.page.wait_for_timeout(600)
            sweep(ed, point(ed, *a), point(ed, *b))
            ed.page.wait_for_timeout(50)
            picked = ed.sel()
            ed.type('new')
            assert ed.leaves() != before
            ed.press('Mod+z')
            eq(ed.leaves(), before, f'{mode}: {a} to {b}')
            eq(ed.sel(), picked)
            ed.press('Mod+Shift+z')
            assert any('new' in t for t in ed.texts()), ed.texts()
            ed.press('Mod+z')
            eq(ed.leaves(), before)


@test
def a_caret_the_browser_takes_out_of_the_document_comes_back(ed):
    ed.open()
    last = ed.leaf('Type anywhere')
    end = last['start'] + last['len']
    # Firefox does this by itself when Down repeats quickly near the last line,
    # but only on some pages, so here a script puts its caret where Down did.
    # Chrome takes the focus away along with the caret, and never did it.
    click(ed, 'Type anywhere', 2)
    ed.press('ArrowDown')
    if FIREFOX:
        ed.js("document.getSelection().collapse(document.getElementById('wordcount').firstChild, 3)")
    ed.page.wait_for_timeout(100)
    eq(ed.sel(), {'anchor': end, 'head': end})
    eq(ed.dom_sel(), {'anchor': end, 'head': end})
    ed.press('ArrowRight')
    ed.type('!')
    eq(ed.texts()[-1], last['text'] + '!')


@test
def shift_moves_the_end_where_the_mouse_let_go(ed):
    write(ed, 'Every town that grew beside a river owes it something.', 'The end')
    start = ed.leaf('Every')['start']
    text = ed.leaf('Every')['text']
    at = lambda word: point(ed, 'Every', text.index(word))

    def picked():
        ed.page.wait_for_timeout(60)
        s = ed.sel()
        eq(ed.dom_sel(), s)
        return text[min(s.values()) - start:max(s.values()) - start]

    def select(a, b):
        # Away first: a press inside the selection would drag it.
        click(ed, 'The end', 1)
        ed.page.wait_for_timeout(550)
        sweep(ed, at(a), at(b))
        eq(picked(), 'grew beside a river ')

    def shift_click(word):
        ed.kb.down('Shift')
        ed.page.mouse.click(*at(word))
        ed.kb.up('Shift')

    word = 'Alt' if MOD == 'Meta' else 'Control'
    for key, forward, backward in (('ArrowLeft', 'grew beside a river', ' grew beside a river '),
                                   ('ArrowRight', 'grew beside a river o', 'rew beside a river '),
                                   (f'{word}+ArrowLeft', 'grew beside a ', 'that grew beside a river ')):
        select('grew', 'owes')
        ed.press(f'Shift+{key}')
        eq(picked(), forward, key)
        select('owes', 'grew')
        ed.press(f'Shift+{key}')
        eq(picked(), backward, key)
    for target, forward, backward in (('river', 'grew beside a ', 'river '), ('town', 'town that ', 'town that grew beside a river '), ('it ', 'grew beside a river owes ', 'owes ')):
        select('grew', 'owes')
        shift_click(target)
        eq(picked(), forward, target)
        select('owes', 'grew')
        shift_click(target)
        eq(picked(), backward, target)
    # A word taken by a double click stays whole on either side.
    for target, want in (('town', 'town that grew beside'), ('owes', 'beside a river ')):
        click(ed, 'The end', 1)
        ed.page.wait_for_timeout(550)
        x, y = at('beside')
        ed.page.mouse.dblclick(x + 12, y)
        eq(picked(), 'beside')
        shift_click(target)
        eq(picked(), want)


if __name__ == '__main__':
    run()
