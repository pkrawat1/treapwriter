"""Footnotes: added, written, gone to and back from, read in passing, deleted,
suggested, copied and moved, in a locked text and in one read from the right."""
import json

from harness import test, eq, run, FIREFOX, MOD
from pdf import page_links, page_texts
from test_breaks import doc, choose
from test_embed import mount, open_page as embed
from test_collab import open_collab, place, wait_converged


def shown(ed, root='tpw.view'):
    """Each drawn line as it reads, a note's with its number in front."""
    return ed.js("""(() => { const v = %s; return v.leaves.map((r) => {
      const n = r.el.dataset.noteNumber;
      const text = r.el.innerText.replace(/\\n$/, '').replace(/\\n/g, '/');
      return r.el.classList.contains('tpw-note') ? `${n ?? ' '}> ${text}` : text;
    }); })()""" % root)


def at(ed):
    return ed.js("""(() => {
      const { anchor, head } = tpw.view.getSelection();
      const r = tpw.view.index.leafAt(head);
      return [r.text.replaceAll('\\u2020', '#'), anchor - r.start, head - r.start];
    })()""")


def settle(ed):
    ed.page.wait_for_timeout(60)


def add(ed, text, off, says):
    ed.caret(text, off)
    ed.press('Mod+Alt+f')
    ed.type(says)


def popup(ed):
    return ed.js("""(() => { const p = document.querySelector('.tpw-note-pop'); return p.hidden ? null : p.innerText.trim(); })()""")


@test
def written_and_back_by_the_keyboard(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'three', None, 'about three')
    eq(shown(ed), ['one two', 'three1', '1> about three'])
    ed.press('Mod+Alt+f')
    eq(at(ed), ['three#', 6, 6], 'back')
    ed.type('!')
    add(ed, 'one', 3, 'about one')
    eq(shown(ed), ['one1 two', 'three2!', '1> about one', '2> about three'])
    ed.press('Alt+Enter')
    eq(at(ed), ['one# two', 4, 4])
    settle(ed)
    eq(popup(ed), 'about one', 'beside the caret')
    ed.press('Escape')
    eq(popup(ed), None)
    ed.press('Alt+Enter')
    eq(at(ed), ['about one', 9, 9])


@test
def a_note_that_begins_with_a_list_item_has_its_number(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'first of one')
    add(ed, 'three', None, 'first of three')
    ed.press('Enter')
    ed.type('second of three')
    look = """(() => tpw.view.leaves.filter((r) => r.el.classList.contains('tpw-note')).map((r) => {
      const [box, before, marker] = [r.el.getBoundingClientRect(), getComputedStyle(r.el, '::before'), getComputedStyle(r.el, '::marker')];
      const text = document.createRange();
      text.selectNodeContents(r.el);
      // The number, how far left of the words it ends, and whether it is in the page.
      // Firefox tells the parts of it apart.
      const said = (style) => (style.content.startsWith('"') ? style.content.replace(/"\s*"/g, '').replaceAll('"', '').trim() : '');
      const at = said(before) ? box.left + parseFloat(before.left) + parseFloat(before.width) : box.left;
      return [r.el.nodeName, said(before) || said(marker), Math.round(text.getBoundingClientRect().left - at) > 0, at > tpw.view.root.getBoundingClientRect().left];
    }))()"""
    eq(ed.js(look), [['P', '1.', True, True], ['P', '2.', True, True], ['P', '', True, True]])
    for keys, tag in (('Mod+Shift+8', 'LI'), ('Mod+Shift+7', 'LI'), ('Mod+Shift+9', 'LI')):
        ed.caret('first of three', 3)
        ed.press(keys)
        eq(ed.js(look), [['P', '1.', True, True], [tag, '2.', True, True], ['P', '', True, True]], keys)
    eq(ed.leaf('first of three')['kind'], 14)
    # The box of a checklist item is still one to tick, and its number leads back.
    box = ed.js("(() => { const b = tpw.view.leaves.find((r) => r.text === 'first of three').el.getBoundingClientRect(); return [b.left, b.top + b.height / 2]; })()")
    ed.page.mouse.click(box[0] + 10, box[1])
    eq(ed.js("tpw.view.leaves.find((r) => r.text === 'first of three').el.dataset.checked"), 'true')
    ed.press('Mod+Shift+8')
    eq(ed.leaf('first of three')['kind'], 9)
    box = ed.js("(() => { const b = tpw.view.leaves.find((r) => r.text === 'first of three').el.getBoundingClientRect(); return [b.left, b.top + b.height / 2]; })()")
    ed.page.mouse.click(box[0] - 44, box[1])
    eq(at(ed), ['three#', 6, 6], 'back by a click on the number')
    # A list that goes on from the text into the notes has it only from the note on.
    ed.caret('three', 0)
    ed.press('Mod+Shift+8')
    ed.caret('second of three', 0)
    ed.press('Mod+Shift+8')
    shifts = ed.js("tpw.view.leaves.filter((r) => r.el.nodeName === 'LI').map((r) => [r.el.classList.contains('tpw-note'), parseFloat(getComputedStyle(r.el).marginInlineStart) > 0])")
    eq(shifts, [[False, False], [True, True], [True, True]])


@test
def by_the_menu_and_one_undo_step(ed):
    doc(ed, ['one two'])
    ed.caret('one', 3)
    choose(ed, 'footnote')
    ed.type('said')
    eq(shown(ed), ['one1 two', '1> said'])
    ed.press('Mod+z')
    eq(shown(ed), ['one1 two', '1> '])
    ed.press('Mod+z')
    eq(shown(ed), ['one two'])


@test
def by_the_mouse(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'about one')
    ref = ed.page.locator('.tpw-noteref').first
    ed.caret('three', 2)
    box = ref.bounding_box()
    ed.page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    ed.page.wait_for_function("!document.querySelector('.tpw-note-pop').hidden")
    eq(popup(ed), 'about one')
    eq(at(ed), ['three', 2, 2], 'the caret stayed')
    ref.click()
    eq(at(ed), ['about one', 9, 9])
    note = ed.page.locator('.tpw-note').first.bounding_box()
    ed.page.mouse.click(note['x'] + 18, note['y'] + note['height'] / 2)
    eq(at(ed), ['one# two', 4, 4])


@test
def arrows_step_over_a_number(ed):
    doc(ed, ['one', 'two'])
    add(ed, 'one', None, 'x')
    ed.caret('one', 2)
    steps = []
    for key in ['ArrowRight'] * 3 + ['ArrowLeft'] * 3 + ['Shift+ArrowRight'] * 2:
        ed.press(key)
        settle(ed)
        steps.append(at(ed))
    eq(steps, [['one#', 3, 3], ['one#', 4, 4], ['two', 0, 0], ['one#', 4, 4], ['one#', 3, 3], ['one#', 2, 2], ['one#', 2, 3], ['one#', 2, 4]])
    ed.type('!')
    eq(shown(ed), ['on!', 'two'])


@test
def deleted_with_its_text_and_told(ed):
    doc(ed, ['one two'])
    add(ed, 'one', 3, 'said')
    ed.press('Mod+Alt+f')
    ed.press('Backspace')
    eq(shown(ed), ['one two'])
    ed.page.wait_for_function("[...document.querySelectorAll('.tpw-toast')].some((t) => !t.hidden && /Undo/.test(t.textContent))")
    ed.press('Mod+z')
    eq(shown(ed), ['one1 two', '1> said'])
    ed.press('Mod+Shift+z')
    eq(shown(ed), ['one two'])


@test
def backspace_in_an_empty_note(ed):
    doc(ed, ['one two'])
    add(ed, 'one', 3, 'x')
    ed.press('Backspace')
    ed.press('Backspace')
    eq(shown(ed), ['one two'])
    eq(at(ed), ['one two', 3, 3])


@test
def everything_selected_and_typed_over(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'a')
    add(ed, 'three', 5, 'b')
    ed.press('Mod+a')
    ed.type('new')
    eq(shown(ed), ['new'])
    ed.press('Mod+z')
    eq(shown(ed), ['one1 two', 'three2', '1> a', '2> b'])


@test
def cut_and_paste(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'said')
    start = ed.leaf('one')['start']
    ed.select(start, start + 4)
    ed.press('Mod+x')
    eq(shown(ed), [' two', 'three'])
    ed.caret('three', None)
    ed.press('Mod+v')
    eq(shown(ed), [' two', 'threeone1', '1> said'])
    ed.press('Mod+v')
    eq(shown(ed), [' two', 'threeone1one2', '1> said', '2> said'])


@test
def dragged_to_another_place(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'said')
    start = ed.leaf('one')['start']
    ed.select(start, start + 4)
    ed.js("""() => {
      const root = document.getElementById('editor');
      const [from, to] = [tpw.view.leaves[0].el, tpw.view.leaves[1].el].map((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect();
      });
      const dt = new DataTransfer();
      const send = (type, x, r) => root.dispatchEvent(new DragEvent(type, { dataTransfer: dt, clientX: x, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
      send('dragstart', from.left + 3, from);
      send('dragover', to.right - 1, to);
      send('drop', to.right - 1, to);
      send('dragend', to.right - 1, to);
    }""")
    eq(shown(ed), [' two', 'threeone1', '1> said'])
    ed.press('Mod+z')
    eq(shown(ed), ['one1 two', 'three', '1> said'])


@test
def in_a_locked_text(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'said')
    ed.js('tpw.view.setReadOnly(true)')
    ed.js("document.querySelector('.tpw-noteref').focus()")
    eq(popup(ed), 'said')
    eq(ed.js("""(() => { const r = document.querySelector('.tpw-noteref');
      return [r.getAttribute('role'), r.getAttribute('aria-label'), document.getElementById(r.getAttribute('aria-describedby')).textContent]; })()"""),
       ['doc-noteref', 'Footnote 1', 'said'])
    ed.press('Enter')
    eq(at(ed), ['said', 4, 4])
    ed.press('Alt+Enter')
    eq(at(ed), ['one# two', 4, 4])
    eq(ed.js("document.activeElement.className"), 'tpw-noteref')
    ed.press('Mod+Alt+f')
    eq(shown(ed), ['one1 two', 'three', '1> said'], 'nothing is added')
    ed.js('tpw.view.setReadOnly(false)')
    eq(ed.js("document.querySelector('.tpw-noteref').hasAttribute('tabindex')"), False)


@test
def suggested(ed):
    doc(ed, ['one two'])
    ed.js("tpw.view.setMode('suggest')")
    add(ed, 'one', 3, 'said')
    eq(shown(ed), ['one1 two', '1> said'])
    eq(ed.js("Boolean(document.querySelector('ins .tpw-noteref'))"), True)
    ed.js("tpw.suggestions.rejectAll()")
    eq(shown(ed), ['one two'])
    ed.press('Mod+z')
    eq(shown(ed), ['one1 two', '1> said'])
    ed.js("tpw.suggestions.acceptAll()")
    eq(shown(ed), ['one1 two', '1> said'])
    eq(ed.js("document.querySelectorAll('ins, .tpw-sug-block').length"), 0)
    ed.caret('one', 4)
    ed.press('Backspace')
    eq(ed.js("document.querySelector('.tpw-note').classList.contains('tpw-note-struck')"), True)
    ed.js("tpw.suggestions.acceptAll()")
    eq(shown(ed), ['one two'])


@test
def read_from_the_right(ed):
    doc(ed, ['\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd'])
    add(ed, '\u05e9', 4, '\u05d4\u05e2\u05e8\u05d4')
    note = ed.page.locator('.tpw-note').first.bounding_box()
    ed.page.mouse.click(note['x'] + note['width'] - 18, note['y'] + note['height'] / 2)
    eq(at(ed)[1:], [5, 5], 'the number is at the right')
    ed.press('ArrowRight')
    settle(ed)
    eq(at(ed)[1:], [4, 4])
    ed.press('ArrowLeft')
    settle(ed)
    eq(at(ed)[1:], [5, 5])


@test
def a_long_text_drawn_in_part(ed):
    ed.open()
    ed.js("""(() => {
      const e = tpw.editor;
      e.load(Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\\n'), 0);
      tpw.view.refresh();
      tpw.view.focus();
    })()""")
    for n in (2500, 10):
        ed.js("""(n) => { const e = tpw.editor; const r = tpw.view.index.rowAt(n); tpw.view.setCaret(r.start + r.len); }""", n)
        ed.press('Mod+Alt+f')
        ed.type(f'note {n}')
    ed.press('Mod+Alt+f')
    eq(at(ed)[0], 'line 10#')
    ed.press('Alt+Enter')
    ed.press('Mod+ArrowRight')
    ed.press('ArrowRight')
    settle(ed)
    eq(at(ed)[0], 'note 2500')
    ed.press('Alt+Enter')
    eq(at(ed)[0], 'line 2500#')
    eq(ed.js("document.querySelector('.tpw-noteref').textContent"), '2')


@test
def a_note_whose_text_a_peer_took(ed):
    doc(ed, ['one two'])
    add(ed, 'one', 3, '')
    ed.js("""(() => { const v = tpw.view; const r = v.leaves.at(-1);
      v.applyUntracked((e) => (v.editor.blockModel === 'newline' ? e.applyEdit(r.start - 1, r.start, '', 9, Date.now(), 0) : e.applyEdit(r.start - 1, r.start + 1, '', 9, Date.now(), 0))); })()""")
    eq(shown(ed), ['one1 two'])
    eq(ed.js("document.querySelector('.tpw-noteref').getAttribute('aria-label')"), 'Note 1, whose text is gone')
    ed.page.locator('.tpw-noteref').first.click()
    ed.type('again')
    eq(shown(ed), ['one1 two', '1> again'])


@test
def two_who_add_notes_at_the_same_moment_have_them_in_order(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0')
    notes = """(who) => tpwc.clients.get(who).view.leaves.filter((r) => r.el.classList.contains('tpw-note')).map((r) => `${r.el.dataset.noteNumber}> ${r.text}`)"""
    place(p, 'carol' if p.evaluate("tpwc.clients.has('carol')") else 'bob', 'Move the', None)
    p.keyboard.press(f'{MOD}+Alt+f')
    p.keyboard.type('the last')
    wait_converged(p)
    for who in ('alice', 'bob'):
        p.evaluate('(who) => tpwc.setLatency(who, 300)', who)
    # Bob's is the first the server hears of, and Alice's reference the first in the text.
    place(p, 'bob', 'Each ', 4)
    p.keyboard.press(f'{MOD}+Alt+f')
    place(p, 'alice', 'Collaborating', 5)
    p.keyboard.press(f'{MOD}+Alt+f')
    wait_converged(p)
    eq([p.evaluate(notes, who) for who in ('alice', 'bob')], [['1> ', '2> ', '3> the last']] * 2)
    # She is in it still, and it is one step to take back.
    p.keyboard.type('hers')
    wait_converged(p)
    eq(p.evaluate(notes, 'bob'), ['1> hers', '2> ', '3> the last'])
    while p.evaluate("tpwc.clients.get('alice').view.editor.canUndo() && tpwc.clients.get('alice').view.leaves.some((r) => r.text === 'hers')"):
        p.keyboard.press(f'{MOD}+z')
    p.keyboard.press(f'{MOD}+z')
    wait_converged(p)
    eq(p.evaluate(notes, 'bob'), ['1> ', '2> the last'])
    eq(p.evaluate("tpwc.clients.get('alice').view.leaves[0].text.includes('\u2020')"), False)


@test
def what_a_note_says_is_only_text(ed):
    doc(ed, ['one two'])
    add(ed, 'one', 3, '<img src=x onerror=alert(1)>')
    ed.press('Mod+Alt+f')
    settle(ed)
    eq(popup(ed), '<img src=x onerror=alert(1)>')
    eq(ed.js("document.querySelectorAll('.tpw-note-pop img').length"), 0)


@test
def on_paper_the_notes_are_at_the_end_with_links_both_ways(ed):
    ed.open()
    # More than is drawn at a time, so the notes are not on the screen.
    ed.js("""() => {
      tpw.editor.load(['first', ...Array.from({ length: 1500 }, (_, i) => `words ${i}`), 'last'].join('\\n'), 0);
      tpw.view.refresh();
      tpw.view.focus();
    }""")
    add(ed, 'first', None, 'about the first')
    ed.press('Enter')
    ed.type('and more')
    ed.press('Mod+Alt+f')
    add(ed, 'last', None, 'about the last')
    ed.press('Mod+Alt+f')
    settle(ed)
    before = ed.html()
    data = ed.page.pdf(format='A4')
    pages = page_texts(data)
    eq([sum(p.count(f'about the {x}') for p in pages) for x in ('first', 'last')], [1, 1], 'and not what shows beside the caret')
    page = lambda text: next(i for i, p in enumerate(pages) if text in p)
    first, last, note1, note2 = (page(x) for x in ('first1', 'last2', 'about the first', 'about the last'))
    eq(first == 0 and note1 >= len(pages) - 2, True)
    ways = {tuple(x) for x in page_links(data)}
    eq(ways, {(first, note1), (page('and more'), first), (last, note2), (note2, last)})
    settle(ed)
    eq(ed.html(), before, 'nothing of it is left')


@test
def a_table_cell_is_copied_with_its_notes(ed):
    ed.open()
    cell = lambda name: ed.leaf(name)['start']
    ed.caret('Name', None)
    ed.press('Mod+Alt+f')
    ed.type('of a cell')
    ed.press('Mod+Alt+f')
    ed.js("([a, b]) => tpw.view.setSelection(a, b)", [cell('Name'), cell('Role') + 2])
    ed.press('Mod+c')
    ed.caret('Notes', None)
    ed.press('Mod+v')
    eq([t for t in shown(ed) if 'of a cell' in t], ['1> of a cell', '2> of a cell'])
    ed.press('Mod+z')
    eq([t for t in shown(ed) if 'of a cell' in t], ['1> of a cell'])


@test
def found_and_commented_on_like_other_text(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'said below')
    ed.press('Mod+f')
    ed.page.locator('.tpw-find-input').fill('below')
    ed.page.wait_for_function("document.querySelector('.tpw-find-count').textContent.includes('1')")
    ed.press('Escape')
    eq(ed.js("(() => { const { anchor, head } = tpw.view.getSelection(); return tpw.editor.textContent(Math.min(anchor, head), Math.max(anchor, head)); })()"), 'below')
    ed.press('Mod+Alt+m')
    ed.page.wait_for_selector('.tpw-comments textarea')
    ed.type('really?')
    ed.press('Mod+Enter')
    eq(ed.js("document.querySelector('.tpw-comment-card[data-thread] .tpw-cc-quote').textContent"), 'below')
    ed.caret('one', 0)
    eq(ed.js("document.querySelectorAll('#editor .tpw-note [data-comment], #editor .tpw-note .tpw-comment').length > 0"), True)


@test
def a_note_holds_no_page_break_contents_or_table(ed):
    doc(ed, ['one two'])
    add(ed, 'one', 3, 'said')
    before = shown(ed)
    ed.press('Mod+Enter')
    ed.caret('said', None)
    if not ed.page.locator('[data-cmd=break]').is_visible():
        ed.page.click('[data-cmd=more]')
    ed.page.click('[data-cmd=break]')
    eq(ed.js("[...document.querySelectorAll('[data-choice]')].filter((b) => !b.disabled && /break|contents/.test(b.dataset.choice)).length"), 0)
    ed.press('Escape')
    eq([t for t in shown(ed) if t.startswith('1')], before[-1:])
    eq(ed.js("tpw.view.leaves.filter((r) => r.atom && r.el.classList.contains('tpw-note')).length"), 0)


@test
def without_a_toolbar(ed):
    embed(ed)
    mount(ed, "doc: '<p>Hello world</p>', toolbar: false")
    ed.js('tpw.focus()')
    ed.js('tpw.view.setCaret(tpw.view.leaves[0].start + 5)')
    eq(ed.js('treapwriter.insertFootnote(tpw.view)'), True)
    ed.type('said')
    eq(shown(ed), ['Hello1 world', '1> said'])
    eq(ed.js('treapwriter.followNote(tpw.view)'), True)
    ed.page.wait_for_function("(() => { const p = document.querySelector('.tpw-note-pop'); return p && !p.hidden && p.innerText.trim() === 'said'; })()")
    html = ed.js('tpw.getHTML()')
    ed.js("tpw.destroy()")
    eq(ed.js("document.querySelectorAll('.tpw-note-pop').length"), 0)
    mount(ed, f'doc: {json.dumps(html)}, readOnly: true')
    eq(shown(ed), ['Hello1 world', '1> said'])


@test
def words_are_counted_with_those_of_the_notes(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'four five')
    ed.page.wait_for_function("document.querySelector('.tpw-statusbar').textContent.includes('5 words')")


if __name__ == '__main__':
    run()
