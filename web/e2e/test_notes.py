"""Footnotes: added, written, gone to and back from, read in passing, deleted,
suggested, copied and moved, in a locked text and in one read from the right."""
from harness import test, eq, run, FIREFOX
from test_breaks import doc, choose
from test_collab import open_collab, place, wait_converged


def shown(ed, root='wg.view'):
    """Each drawn line as it reads, a note's with its number in front."""
    return ed.js("""(() => { const v = %s; return v.leaves.map((r) => {
      const n = r.el.dataset.noteNumber;
      const text = r.el.innerText.replace(/\\n$/, '').replace(/\\n/g, '/');
      return r.el.classList.contains('wg-note') ? `${n ?? ' '}> ${text}` : text;
    }); })()""" % root)


def at(ed):
    return ed.js("""(() => {
      const { anchor, head } = wg.view.getSelection();
      const r = wg.view.index.leafAt(head);
      return [r.text.replaceAll('\\u2020', '#'), anchor - r.start, head - r.start];
    })()""")


def settle(ed):
    ed.page.wait_for_timeout(60)


def add(ed, text, off, says):
    ed.caret(text, off)
    ed.press('Mod+Alt+f')
    ed.type(says)


def popup(ed):
    return ed.js("""(() => { const p = document.querySelector('.wg-note-pop'); return p.hidden ? null : p.innerText.trim(); })()""")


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
    ref = ed.page.locator('.wg-noteref').first
    ed.caret('three', 2)
    box = ref.bounding_box()
    ed.page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    ed.page.wait_for_function("!document.querySelector('.wg-note-pop').hidden")
    eq(popup(ed), 'about one')
    eq(at(ed), ['three', 2, 2], 'the caret stayed')
    ref.click()
    eq(at(ed), ['about one', 9, 9])
    note = ed.page.locator('.wg-note').first.bounding_box()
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
    ed.page.wait_for_function("[...document.querySelectorAll('.wg-toast')].some((t) => !t.hidden && /Undo/.test(t.textContent))")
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
def in_a_locked_text(ed):
    doc(ed, ['one two', 'three'])
    add(ed, 'one', 3, 'said')
    ed.js('wg.view.setReadOnly(true)')
    ed.js("document.querySelector('.wg-noteref').focus()")
    eq(popup(ed), 'said')
    eq(ed.js("""(() => { const r = document.querySelector('.wg-noteref');
      return [r.getAttribute('role'), r.getAttribute('aria-label'), document.getElementById(r.getAttribute('aria-describedby')).textContent]; })()"""),
       ['doc-noteref', 'Footnote 1', 'said'])
    ed.press('Enter')
    eq(at(ed), ['said', 4, 4])
    ed.press('Alt+Enter')
    eq(at(ed), ['one# two', 4, 4])
    eq(ed.js("document.activeElement.className"), 'wg-noteref')
    ed.press('Mod+Alt+f')
    eq(shown(ed), ['one1 two', 'three', '1> said'], 'nothing is added')
    ed.js('wg.view.setReadOnly(false)')
    eq(ed.js("document.querySelector('.wg-noteref').hasAttribute('tabindex')"), False)


@test
def suggested(ed):
    doc(ed, ['one two'])
    ed.js("wg.view.setMode('suggest')")
    add(ed, 'one', 3, 'said')
    eq(shown(ed), ['one1 two', '1> said'])
    eq(ed.js("Boolean(document.querySelector('ins .wg-noteref'))"), True)
    ed.js("wg.suggestions.rejectAll()")
    eq(shown(ed), ['one two'])
    ed.press('Mod+z')
    eq(shown(ed), ['one1 two', '1> said'])
    ed.js("wg.suggestions.acceptAll()")
    eq(shown(ed), ['one1 two', '1> said'])
    eq(ed.js("document.querySelectorAll('ins, .wg-sug-block').length"), 0)
    ed.caret('one', 4)
    ed.press('Backspace')
    eq(ed.js("document.querySelector('.wg-note').classList.contains('wg-note-struck')"), True)
    ed.js("wg.suggestions.acceptAll()")
    eq(shown(ed), ['one two'])


@test
def read_from_the_right(ed):
    doc(ed, ['\u05e9\u05dc\u05d5\u05dd \u05e2\u05d5\u05dc\u05dd'])
    add(ed, '\u05e9', 4, '\u05d4\u05e2\u05e8\u05d4')
    note = ed.page.locator('.wg-note').first.bounding_box()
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
      const e = wg.editor;
      e.load(Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\\n'), 0);
      wg.view.refresh();
      wg.view.focus();
    })()""")
    for n in (2500, 10):
        ed.js("""(n) => { const e = wg.editor; const r = wg.view.index.rowAt(n); wg.view.setCaret(r.start + r.len); }""", n)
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
    eq(ed.js("document.querySelector('.wg-noteref').textContent"), '2')


@test
def a_note_whose_text_a_peer_took(ed):
    doc(ed, ['one two'])
    add(ed, 'one', 3, '')
    ed.js("""(() => { const v = wg.view; const r = v.leaves.at(-1);
      v.applyUntracked((e) => (v.editor.blockModel === 'newline' ? e.applyEdit(r.start - 1, r.start, '', 9, Date.now(), 0) : e.applyEdit(r.start - 1, r.start + 1, '', 9, Date.now(), 0))); })()""")
    eq(shown(ed), ['one1 two'])
    eq(ed.js("document.querySelector('.wg-noteref').getAttribute('aria-label')"), 'Note 1, whose text is gone')
    ed.page.locator('.wg-noteref').first.click()
    ed.type('again')
    eq(shown(ed), ['one1 two', '1> again'])


@test
def what_a_note_says_is_only_text(ed):
    doc(ed, ['one two'])
    add(ed, 'one', 3, '<img src=x onerror=alert(1)>')
    ed.press('Mod+Alt+f')
    settle(ed)
    eq(popup(ed), '<img src=x onerror=alert(1)>')
    eq(ed.js("document.querySelectorAll('.wg-note-pop img').length"), 0)


if __name__ == '__main__':
    run()
