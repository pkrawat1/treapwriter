"""Pieces of work as a writer does them, by mouse and keys only: the faults
that such runs showed and no test of one feature did, and three of the runs.
"""
import base64
import os

from harness import test, eq, run, FIREFOX, MOD
from test_collab import open_collab, wait_converged
from test_images import png

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'test', 'fixtures')

# What the page shows against what a new view of the same document would, and
# whether the browser's selection is the view's and can be seen. A string says
# what is wrong. The style of a suggestion lists its parts in no fixed order.
SOUND = """async (client) => {
  const { DomView } = await import('/src/dom/dom-view.js');
  const v = client ? tpwc.clients.get(client).view : tpw.view;
  const lines = (root) => {
    const out = [];
    const walk = (n) => {
      if (n.nodeType === Node.TEXT_NODE && n.data) out.push(n.data);
      if (n.nodeType !== Node.ELEMENT_NODE) return;
      const type = ['OL', 'UL', 'LI', 'TD'].includes(n.tagName) ? [n.getAttribute('data-level'), n.getAttribute('value'), n.colSpan] : [];
      out.push([n.tagName, ...type].join(' '));
      if (!n.dataset.tpwAtom) n.childNodes.forEach(walk);
    };
    root.childNodes.forEach(walk);
    return out;
  };
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;left:-9999px;width:600px';
  const root = host.appendChild(document.createElement('div'));
  document.body.append(host);
  // A view holds one editor, so the page's own goes on once this is gone.
  const fresh = new DomView(root, v.editor, { authorId: () => 0 });
  const [shown, wanted] = [lines(v.root), lines(root)];
  fresh.destroy();
  host.remove();
  const at = wanted.findIndex((l, i) => l !== shown[i]);
  if (at >= 0 || shown.length !== wanted.length) return `the page shows ${shown.slice(at - 2, at + 3)} and not ${wanted.slice(at - 2, at + 3)}`;
  if (!v.hasFocus()) return '';
  const s = document.getSelection(), want = v.getSelection();
  const got = { anchor: v.domToPos(s.anchorNode, s.anchorOffset), head: v.domToPos(s.focusNode, s.focusOffset) };
  if (got.anchor !== want.anchor || got.head !== want.head) return `the browser selects ${JSON.stringify(got)}, the view ${JSON.stringify(want)}`;
  const r = document.createRange();
  r.setStart(s.focusNode, s.focusOffset);
  const [box] = r.getClientRects(), pane = v.scroller.getBoundingClientRect();
  return box && (box.top < pane.top - 1 || box.bottom > pane.bottom + 1) ? `the caret at ${box.top} is out of sight` : '';
}"""


def sound(ed, after, client=''):
    ed.page.wait_for_timeout(60)
    eq(ed.page.evaluate(SOUND, client), '', after)


def point(ed, text, off=0, client=''):
    """The screen point before the character `off` into the first sight of
    `text`, scrolled to with the wheel if it is out of sight."""
    for _ in range(40):
        x, y, top, bottom = ed.js("""([text, off, client]) => {
          const view = client ? tpwc.clients.get(client).view : tpw.view;
          const walk = document.createTreeWalker(view.root, NodeFilter.SHOW_TEXT);
          for (let n = walk.nextNode(); n; n = walk.nextNode()) {
            const i = n.data.indexOf(text);
            if (i < 0) continue;
            const r = document.createRange();
            r.setStart(n, i + off);
            r.setEnd(n, i + off + 1);
            const b = r.getBoundingClientRect(), s = view.scroller.getBoundingClientRect();
            return [b.left + 0.5, b.top + b.height / 2, Math.max(0, s.top), Math.min(innerHeight, s.bottom)];
          }
          throw new Error(`no ${text} on the page`);
        }""", [text, off, client])
        if top + 15 <= y <= bottom - 15:
            return [x, y]
        ed.page.mouse.move(x, (top + bottom) / 2)
        ed.page.mouse.wheel(0, y - (top + bottom) / 2)
        ed.page.wait_for_timeout(100)
    raise AssertionError(f'{text!r} does not come into view')


def click(ed, text, off=0, client=''):
    ed.page.mouse.click(*point(ed, text, off, client))


def dblclick(ed, text, off=1, client=''):
    # The clicks before it would count as its first ones.
    ed.page.wait_for_timeout(550)
    ed.page.mouse.dblclick(*point(ed, text, off, client))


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
        # The words are counted a while after the page has opened. Without them
        # the script would clear the selection, which Down never does.
        ed.page.wait_for_function("document.getElementById('wordcount').firstChild")
        ed.js("document.getSelection().collapse(document.getElementById('wordcount').firstChild, 3)")
    ed.page.wait_for_function("""(end) => {
      const s = document.getSelection();
      return tpw.view.getSelection().head === end && tpw.view.domToPos(s.anchorNode, s.anchorOffset) === end;
    }""", arg=end)
    eq(ed.sel(), {'anchor': end, 'head': end})
    eq(ed.dom_sel(), {'anchor': end, 'head': end})
    ed.press('ArrowRight')
    ed.type('!')
    eq(ed.texts()[-1], last['text'] + '!')


@test
def the_first_drag_keeps_where_it_began(ed):
    # The status bar grew when its first count came, which moved the text away
    # from under a drag. Chrome then lost the start of the selection once the
    # mouse came back over it.
    ed.open()
    top = lambda: ed.js("document.querySelector('.tpw-statusbar').getBoundingClientRect().top")
    before = top()
    start = ed.leaf('Type anywhere')['start']
    mouse = ed.page.mouse
    x, y = point(ed, 'Type anywhere', 5)
    mouse.move(x, y)
    mouse.down()
    mouse.move(x + 40, y, steps=4)
    mouse.move(x, before + 5, steps=8)
    ed.page.wait_for_function("document.getElementById('wordcount').textContent")
    eq(top(), before)
    mouse.move(*point(ed, 'Type anywhere', 15), steps=8)
    mouse.move(*point(ed, 'Type anywhere', 2), steps=13)
    ed.page.wait_for_timeout(60)
    mouse.up()
    eq(ed.sel(), {'anchor': start + 5, 'head': start + 2})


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
        dblclick(ed, 'beside', 1)
        eq(picked(), 'beside')
        shift_click(target)
        eq(picked(), want)


# The mock cannot merge cells.
@test(backends=['wasm'])
def an_essay_written_and_revised(ed):
    write(ed, 'x')
    ed.press('Backspace')
    for step in ('# The river and the town', 'Enter', 'Every town that grew beside a river owes it something.', 'Enter', '## Trade', 'Enter',
                 'Three goods made the town rich:', 'Enter', '- Timber', 'Enter', 'Tab', 'from the hills', 'Enter', 'Shift+Tab', 'Grain', 'Enter', 'Paper', 'Enter', 'Enter',
                 '1. Grain, by 1300', 'Enter', 'Timber, by 1500', 'Enter', 'Enter', '> A strong brown god.', 'Enter', 'Enter', 'See https://example.org/marlow for more.', 'Enter', '$$E = mc^2$$', 'Enter', 'The end'):
        (ed.press if step in ('Enter', 'Tab', 'Shift+Tab') else ed.type)(step)
    sound(ed, 'written')
    written = ed.leaves()
    word = 'Alt' if MOD == 'Meta' else 'Control'
    # A word dragged to another line, a line taken out by keys and put back
    # elsewhere, a table in the middle, and a word replaced everywhere.
    dblclick(ed, 'hills')
    ed.page.wait_for_timeout(550)
    a, b = point(ed, 'hills', 2), point(ed, 'Paper', 0)
    m = ed.page.mouse
    m.move(*a)
    m.down()
    ed.page.wait_for_timeout(200)
    m.move(a[0] + 6, a[1] + 1, steps=3)
    m.move(*b, steps=6)
    m.move(*b)
    m.up()
    sound(ed, 'a word dragged')
    assert 'hillsPaper' in ed.texts(), ed.texts()
    click(ed, 'Timber, by', 0)
    ed.press('Shift+ArrowDown')
    ed.press('Mod+x')
    sound(ed, 'an item cut')
    click(ed, 'Grain, by', 0)
    ed.press('Mod+v')
    sound(ed, 'an item pasted')
    click(ed, 'Three goods', 0)
    ed.press('ArrowLeft')
    ed.press('Enter')
    ed.page.click('#table-btn')
    for cell in ('Good', 'Year', 'Tons', 'Grain', '1300', '40', 'Timber', '1500', '90'):
        ed.type(cell)
        ed.press('Tab')
    sound(ed, 'a table filled')
    sweep(ed, point(ed, '1300', 1), point(ed, '40', 1))
    ed.page.click('text="Merge"')
    ed.type(' tons')
    sound(ed, 'cells merged')
    for _ in range(3):
        ed.press('ArrowUp')
    ed.press(f'{word}+Backspace')
    sound(ed, 'out of the table and a word deleted')
    ed.press('Mod+Shift+h')
    ed.type('town')
    ed.page.keyboard.press('Tab')
    ed.page.locator('[aria-label="Replace with"]').first.fill('city')
    ed.page.locator('[aria-label="Replace all matches"]').first.click()
    ed.press('Escape')
    sound(ed, 'replaced')
    assert not any('town' in t for t in ed.texts()), ed.texts()
    revised = ed.leaves()
    undone = 0
    while ed.leaves() != written:
        ed.press('Mod+z')
        undone += 1
        assert undone < 60, 'undo never comes back to the first draft'
    sound(ed, 'undone')
    for _ in range(undone):
        ed.press('Mod+Shift+z')
    eq(ed.leaves(), revised)
    sound(ed, 'redone')


@test(backends=['wasm'])
def a_word_file_edited_saved_and_opened_again(ed):
    def open_file(data):
        ed.page.click('#file-btn')
        with ed.page.expect_file_chooser() as chooser:
            ed.page.click('text=Open file (replace document)...')
        kind = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        chooser.value.set_files([{'name': 'report.docx', 'mimeType': kind, 'buffer': data}])

    ed.open()
    with open(os.path.join(FIXTURES, 'word-lists-table.docx'), 'rb') as f:
        open_file(f.read())
    ed.page.wait_for_function("tpw.view.leaves.some((l) => l.text === 'Second')")
    click(ed, 'Second', 3)
    ed.press('Mod+ArrowRight')
    ed.press('Enter')
    ed.type('Between')
    dblclick(ed, 'strong')
    ed.type('bold')
    click(ed, 'Tall', 2)
    ed.press('Tab')
    ed.type('typed in a cell')
    sound(ed, 'edited')
    edited = ed.leaves()
    ed.page.click('#file-btn')
    with ed.page.expect_download() as saved:
        ed.page.click('text=Export as Word (.docx)')
    with open(saved.value.path(), 'rb') as f:
        data = f.read()
    click(ed, 'Between', 1)
    ed.press('Mod+a')
    ed.press('Delete')
    open_file(data)
    ed.page.wait_for_function("tpw.view.leaves.some((l) => l.text === 'Between')")
    eq(ed.leaves(), edited)
    sound(ed, 'opened again')


# The mock's rebase does not converge under edits like these.
@test(backends=['wasm'])
def a_teacher_and_two_students_on_one_page(ed):
    p = open_collab(ed.page, ed.backend, 'clients=3&latency=150')
    p.set_viewport_size({'width': 1680, 'height': 950})
    pane = lambda who: f'.collab-client[data-client="{who}"]'
    agree = lambda after: (wait_converged(p), [sound(ed, f'{after}, for {who}', who) for who in ('alice', 'bob', 'carol')])
    texts = lambda: p.evaluate("tpwc.clients.get('alice').view.leaves.map((l) => l.text)")

    click(ed, 'Move the', 2, 'alice')
    ed.press('Mod+ArrowDown')
    ed.press('Enter')
    ed.type('The bee is a worker. It visits a thousand flowers a day.')
    ed.press('Enter')
    # This page has no button for a table.
    p.evaluate("tpwc.clients.get('alice').view.insertTable(2, 2)")
    for cell in ('Nurse', 'feeds brood', 'Guard'):
        ed.type(cell)
        ed.press('Tab')
    ed.type('keeps the door')
    agree('written')

    p.select_option(f'{pane("bob")} [data-cmd="mode"]', 'suggest')
    dblclick(ed, 'thousand', 1, 'bob')
    ed.type('hundred')
    dblclick(ed, 'worker', 2, 'carol')
    ed.press('Mod+Alt+m')
    p.wait_for_selector(f'{pane("carol")} textarea')
    ed.type('Say female?')
    ed.press('Mod+Enter')
    click(ed, 'visits', 0, 'alice')
    ed.type('patiently ')
    agree('a suggestion and a comment')

    # Bob leaves, and all three go on in the same table and paragraph.
    p.click(f'{pane("bob")} .offline-btn')
    click(ed, 'feeds brood', 5, 'bob')
    ed.type(' the')
    click(ed, 'flowers', 0, 'bob')
    ed.type('red ')
    dblclick(ed, 'door', 1, 'alice')
    ed.type('gate')
    click(ed, 'Nurse', 0, 'carol')
    ed.type('Young ')
    click(ed, 'The bee', 4, 'carol')
    ed.type('honey ')
    p.click(f'{pane("bob")} .offline-btn')
    agree('bob is back')
    eq(texts()[3:8], ['The honey bee is a worker. It patiently visits a thousandhundred red flowers a day.', 'Young Nurse', 'feeds the brood', 'Guard', 'keeps the gate'])

    click(ed, 'hundred', 2, 'alice')
    p.locator(f'{pane("alice")} button', has_text='Accept').last.click()
    agree('accepted')
    eq(texts()[3], 'The honey bee is a worker. It patiently visits a hundred red flowers a day.')
    # Undo takes back the teacher's answer and nobody else's words.
    click(ed, 'Guard', 1, 'alice')
    ed.press('Mod+z')
    agree('the answer undone')
    eq(texts()[3], 'The honey bee is a worker. It patiently visits a thousandhundred red flowers a day.')


if __name__ == '__main__':
    run()
