"""What happens in the background while somebody is in the middle of something:
a peer edits around or under it, or the page is locked. The keyboard, what is
open and what was typed stay theirs."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from harness import test, run, eq  # noqa: E402
from test_images import png, paste_file  # noqa: E402

SETUP = """(b64) => {
  const row = (r) => `<tr>${[1, 2, 3].map((c) => `<td>c${r}${c}</td>`).join('')}</tr>`;
  const fill = (n) => '<p>some more words to fill a line of text</p>'.repeat(n);
  tpw.ed.setHTML(`<h1>Title</h1>${fill(30)}<p>alpha beta gamma delta</p><p>second beta line</p><p>go to <a href="https://example.com/">docs</a> now</p>`
    + `<ol><li>num one</li><li>num two</li></ol><table>${row(1)}${row(2)}${row(3)}</table>`
    + `<p><img src="data:image/png;base64,${b64}" alt="pic" width="60"></p>${fill(20)}`);
  const text = () => tpw.editor.text(0, tpw.editor.len());
  window.T = {
    text,
    at: (word) => text().indexOf(word),
    select(word, from = 0, to = word.length) {
      const p = T.at(word);
      tpw.view.focus();
      tpw.view.setSelection(p + from, p + to);
      tpw.view._leafRowAt(p).el.scrollIntoView({ block: 'center' });
    },
    peer: (edit) => tpw.view.applyUntracked(edit),
    put(word, text) { T.peer((e) => { const p = T.at(word); e.applyEdit(p, p, text, 9, 0, 0); }); },
    cut(word) { T.peer((e) => { const p = T.at(word); e.applyEdit(p, p + word.length, '', 9, 0, 0); }); },
    thread: (op) => tpw.comments.store.apply({ id: [...tpw.comments.store.threads.keys()][0], ...op }),
    box(el) { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; },
    cell: (text) => T.box([...document.querySelectorAll('#editor td')].find((td) => td.textContent === text)),
    cells: () => [...document.querySelectorAll('#editor tr')].map((r) => [...r.cells].map((c) => c.innerText.trim()).join('/')),
    shows: (css) => [...document.querySelectorAll(css)].some((el) => el.getClientRects().length),
    focus: () => (tpw.view.root.contains(document.activeElement) ? 'text' : document.activeElement.className || document.activeElement.nodeName),
  };
}"""
ABOVE = "T.put('some', 'A peer writes a line up here that is long enough to wrap in this window. '.repeat(6))"
# Lines above and an edit inside have the table drawn anew.
REDRAW = "T.peer((e) => { let p = T.at('c22'); e.applyEdit(p, p, 'x', 9, 0, 0); p = T.at('some'); e.applyEdit(p, p, 'a\\nb\\nc', 9, 0, 0); })"
CARD = '.tpw-comment-card:not(.tpw-comment-composer)'


def begin(ed):
    ed.open()
    ed.js(f'({SETUP})', png(60, 60))
    settle(ed)


def settle(ed):
    ed.js('(async () => { for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r)); })()')


def do(ed, js):
    ed.js(f'void ({js})')
    settle(ed)


def lock(ed, on):
    do(ed, f"tpw.view.setReadOnly({'true' if on else 'false'})")


def comment(ed, word, text):
    do(ed, f"T.select('{word}')")
    ed.press('Mod+Alt+KeyM')
    ed.type(text)
    ed.press('Mod+Enter')
    settle(ed)


def held(ed, field, value):
    """The keyboard is in this field, with this in it."""
    eq(ed.js("[document.activeElement.className.split(' ')[0], document.activeElement.value]"), [field, value])


def widths(ed):
    return ed.js("[...document.querySelectorAll('#editor col')].map((c) => c.getBoundingClientRect().width)")


def number_field(ed):
    do(ed, "T.select('num two', 3, 3)")
    ed.press('Shift+F10')
    ed.page.click('.tpw-table-menu [data-action=start-at]')
    ed.press('Mod+a')


# --- the page is locked for a moment

@test
def a_comment_goes_on_after_a_lock(ed):
    begin(ed)
    do(ed, "T.select('gamma')")
    ed.press('Mod+Alt+KeyM')
    ed.type('Which ')
    lock(ed, True)
    held(ed, 'tpw-cc-new', 'Which ')
    ed.press('Mod+Enter')
    lock(ed, False)
    ed.type('one?')
    held(ed, 'tpw-cc-new', 'Which one?')
    ed.press('Mod+Enter')
    eq(ed.js('[...tpw.comments.store.threads.values()].map((t) => t.text)'), ['Which one?'])


@test
def a_link_goes_on_after_a_lock(ed):
    begin(ed)
    do(ed, "T.select('gamma')")
    ed.press('Mod+k')
    ed.type('exam')
    lock(ed, True)
    ed.press('Enter')
    lock(ed, False)
    held(ed, 'tpw-link-url', 'exam')
    ed.type('ple.org')
    ed.press('Enter')
    eq(ed.js("[...document.querySelectorAll('#editor a')].map((a) => a.textContent + ' ' + a.getAttribute('href'))"), ['gamma https://example.org', 'docs https://example.com/'])


@test
def an_image_address_goes_on_after_a_lock(ed):
    begin(ed)
    do(ed, "T.select('gamma', 5, 5)")
    ed.js('tpw.formatBar.buttons.image.click()')
    ed.type('exam')
    lock(ed, True)
    ed.press('Enter')
    lock(ed, False)
    held(ed, 'tpw-image-url', 'exam')
    ed.type('ple.org/a.png')
    ed.press('Enter')
    assert 'example.org/a.png' in ed.js('T.text()')


@test
def the_words_for_an_image_go_on_after_a_lock(ed):
    begin(ed)
    do(ed, "document.querySelector('#editor img').scrollIntoView({ block: 'center' })")
    ed.page.mouse.click(*ed.js("T.box(document.querySelector('#editor img'))"))
    ed.page.click('.tpw-image-alt')
    ed.press('End')
    ed.type(' of')
    lock(ed, True)
    ed.press('Enter')
    lock(ed, False)
    held(ed, 'tpw-image-alt', 'pic of')
    ed.type(' me')
    ed.press('Enter')
    settle(ed)
    eq(ed.js("document.querySelector('#editor img').alt"), 'pic of me')


@test
def a_replacement_goes_on_after_a_lock(ed):
    begin(ed)
    ed.press('Mod+f')
    ed.type('gamma')
    ed.press('Mod+h')
    ed.page.click('.tpw-find-replace')
    ed.type('GA')
    lock(ed, True)
    ed.press('Enter')
    # The buttons beside it say that they do nothing for now.
    eq(ed.js("[...document.querySelectorAll('.tpw-find-replace-one, .tpw-find-replace-all')].map((b) => b.disabled)"), [True, True])
    lock(ed, False)
    eq(ed.js("[...document.querySelectorAll('.tpw-find-replace-one, .tpw-find-replace-all')].map((b) => b.disabled)"), [False, False])
    held(ed, 'tpw-find-replace', 'GA')
    ed.type('MMA')
    ed.press('Enter')
    assert 'beta GAMMA delta' in ed.js('T.text()')
    # Nobody who is done there is left with a row that does nothing.
    lock(ed, True)
    ed.page.focus('.tpw-find-input')
    eq(ed.js("T.shows('.tpw-find-replace')"), False)


@test(backends=['wasm'])
def a_list_number_goes_on_after_a_lock(ed):
    begin(ed)
    number_field(ed)
    ed.type('1')
    lock(ed, True)
    ed.press('Enter')
    lock(ed, False)
    ed.type('7')
    ed.press('Enter')
    settle(ed)
    eq(ed.js("document.querySelectorAll('#editor ol li')[1].getAttribute('value')"), '17')


@test
def a_lock_that_turns_a_button_off_puts_the_keyboard_in_the_text(ed):
    begin(ed)
    do(ed, "T.select('gamma')")
    ed.page.focus('[data-cmd=bold]')
    lock(ed, True)
    eq(ed.js('T.focus()'), 'text')
    lock(ed, False)
    do(ed, "T.select('docs', 2, 2)")
    ed.page.focus('.tpw-link-edit')
    lock(ed, True)
    eq(ed.js('T.focus()'), 'text')


# --- a peer answers, takes away or edits what is in use

@test
def a_reply_field_stays_when_a_peer_resolves_the_comment_before_the_first_word(ed):
    begin(ed)
    comment(ed, 'gamma', 'Why?')
    ed.page.click('.tpw-cc-reply-input')
    do(ed, "T.thread({ op: 'resolve', value: true })")
    ed.type('Because')
    held(ed, 'tpw-cc-reply-input', 'Because')


@test
def a_reply_is_kept_when_a_peer_deletes_the_commented_words(ed):
    begin(ed)
    comment(ed, 'gamma', 'Why?')
    ed.page.click('.tpw-cc-reply-input')
    ed.type('Beca')
    do(ed, "T.cut('gamma')")
    ed.type('use')
    held(ed, 'tpw-cc-reply-input', 'Because')
    assert 'gone' in ed.js(f"document.querySelector('{CARD} [role=alert]').textContent")
    ed.press('Mod+Enter')
    held(ed, 'tpw-cc-reply-input', 'Because')
    ed.press('Escape')
    settle(ed)
    eq([ed.js(f"T.shows('{CARD}')"), ed.js('T.focus()')], [False, 'text'])


@test
def the_button_of_a_card_keeps_the_keyboard_when_a_peer_replies(ed):
    begin(ed)
    comment(ed, 'gamma', 'Why?')
    ed.page.focus('.tpw-cc-resolve')
    do(ed, "T.thread({ op: 'reply', reply: { id: 'r', author: { id: 'b', name: 'Bob' }, text: 'Hm', time: 5 } })")
    ed.press('Enter')
    eq(ed.js('[...tpw.comments.store.threads.values()][0].resolved'), True)


@test
def a_key_for_a_card_that_has_just_gone_does_not_edit_the_text(ed):
    begin(ed)
    comment(ed, 'gamma', 'Why?')
    do(ed, "T.select('gamma')")
    ed.page.focus('.tpw-cc-resolve')
    before = ed.js('T.text()')
    ed.js("void T.thread({ op: 'resolve', value: true })")
    ed.page.wait_for_function("T.focus() === 'text'")
    ed.press('Enter')
    eq(ed.js('T.text()'), before)
    ed.page.wait_for_timeout(700)
    ed.type('x')
    assert 'beta x delta' in ed.js('T.text()'), 'after a pause the keys are for the text'


@test
def typing_goes_on_right_after_deleting_a_comment(ed):
    begin(ed)
    comment(ed, 'gamma', 'Why?')
    do(ed, "T.select('second')")
    ed.page.click('.tpw-cc-delete')
    ed.page.keyboard.type('fresh')
    assert 'fresh beta line' in ed.js('T.text()'), ed.js('T.text()')


@test
def a_link_whose_words_a_peer_deletes_says_so(ed):
    begin(ed)
    do(ed, "T.select('gamma')")
    ed.press('Mod+k')
    ed.type('exam')
    ed.js("void T.cut('gamma')")
    ed.type('ple.org')
    eq(ed.js('T.focus()'), 'text')
    assert 'ple.org' not in ed.js('T.text()'), 'the rest of the address is not for the text'
    assert 'linking is gone' in ed.js("document.querySelector('.tpw-toast').textContent")


@test
def an_image_a_peer_deletes_while_it_is_described_says_so(ed):
    begin(ed)
    do(ed, "document.querySelector('#editor img').scrollIntoView({ block: 'center' })")
    ed.page.mouse.click(*ed.js("T.box(document.querySelector('#editor img'))"))
    ed.page.click('.tpw-image-alt')
    ed.type(' of')
    do(ed, "T.peer((e) => { const l = tpw.view.leaves.find((x) => x.text.startsWith('![pic')); e.applyEdit(l.start, l.start + l.len, '', 9, 0, 0); })")
    assert 'describing is gone' in ed.js("document.querySelector('.tpw-toast').textContent")


@test
def the_current_match_stays_when_a_peer_deletes_text_above(ed):
    begin(ed)
    ed.press('Mod+f')
    ed.type('beta')
    ed.press('Enter')
    eq(ed.page.inner_text('.tpw-find-count'), '2 of 2')
    do(ed, "T.peer((e) => { const p = T.at('some more'); e.applyEdit(p, p + 30, '', 9, 0, 0); })")
    eq(ed.page.inner_text('.tpw-find-count'), '2 of 2')


# --- a pasted picture is still being read

SLOW = """() => {
  const wait = new Promise((ok) => { T.read = ok; });
  for (const [on, name] of [[Blob.prototype, 'arrayBuffer'], [FileReader.prototype, 'readAsDataURL']]) {
    const real = on[name];
    on[name] = function (...a) { return wait.then(() => real.apply(this, a)); };
  }
}"""


def lands_after(ed, js):
    begin(ed)
    ed.js(SLOW)
    do(ed, "T.select('gamma', 5, 5)")
    paste_file(ed)
    do(ed, js)
    ed.js('T.read()')
    ed.page.wait_for_function("document.querySelectorAll('#editor img').length === 2")
    settle(ed)


@test
def a_picture_that_lands_late_leaves_the_selection_for_a_comment(ed):
    lands_after(ed, "T.select('beta', 4, 0)")
    eq(ed.js('getSelection().toString()'), 'beta')
    ed.press('Mod+Alt+KeyM')
    ed.type('Why?')
    ed.press('Mod+Enter')
    eq(ed.js('[...tpw.comments.store.threads.values()].map((t) => t.text)'), ['Why?'])
    lands_after(ed, "T.select('gamma')")
    ed.type('G')
    eq(ed.js("document.querySelectorAll('#editor img').length"), 2, 'it is not part of what was selected')


@test
def a_picture_that_lands_late_leaves_the_caret_where_somebody_types_now(ed):
    lands_after(ed, "T.select('second', 6, 6)")
    ed.type('ly')
    text = ed.js('T.text()')
    assert 'secondly beta line' in text, text[-600:]
    assert text.index('![') < text.index('secondly'), 'it is where it was pasted'


# --- a peer writes above, and the view scrolls to keep the text still

@test
def a_table_menu_stays_when_a_peer_writes_above(ed):
    begin(ed)
    do(ed, "T.select('c22', 1, 1)")
    ed.press('Shift+F10')
    do(ed, ABOVE)
    ed.press('ArrowDown')
    ed.press('Enter')
    settle(ed)
    eq(ed.js('T.cells()'), ['c11/c12/c13', 'c21/c22/c23', '//', 'c31/c32/c33'])
    ed.press('Shift+F10')
    do(ed, "document.querySelector('.tpw-scroller').scrollBy(0, 40)")
    eq([ed.js("T.shows('.tpw-table-menu')"), ed.js('T.focus()')], [False, 'text'], 'the user scrolled')


@test(backends=['wasm'])
def a_list_number_stays_when_a_peer_writes_above(ed):
    begin(ed)
    number_field(ed)
    ed.type('1')
    do(ed, ABOVE)
    ed.type('7')
    ed.press('Enter')
    settle(ed)
    eq(ed.js("document.querySelectorAll('#editor ol li')[1].getAttribute('value')"), '17')


@test(backends=['wasm'])
def a_pressed_card_stays_under_the_pointer_when_a_peer_writes_above(ed):
    begin(ed)
    do(ed, "T.select('gamma', 5, 5)")
    do(ed, "tpw.view.setMode('suggest')")
    ed.type('NEW')
    do(ed, "tpw.view.setMode('edit')")
    m = ed.page.mouse
    m.move(*ed.js("T.box(document.querySelector('.tpw-sug-reject'))"))
    m.down()
    do(ed, ABOVE)
    m.up()
    settle(ed)
    assert 'NEW' not in ed.js('T.text()')


# --- tables

@test(backends=['wasm'])
def cells_beside_a_column_a_peer_deletes_are_not_selected(ed):
    begin(ed)
    do(ed, "T.select('c11', 1, 1)")
    m = ed.page.mouse
    m.move(*ed.js("T.cell('c11')"))
    m.down()
    m.move(*ed.js("T.cell('c22')"), steps=4)
    m.up()
    do(ed, "T.peer((e) => e.tableDeleteColumn(T.at('c22'), 1, 9, 0))")
    ed.press('Backspace')
    settle(ed)
    eq(ed.js('T.cells()'), ['/c13', '/c23', 'c31/c33'])


@test(backends=['wasm'])
def a_drag_over_cells_goes_on_in_a_table_that_was_drawn_anew(ed):
    begin(ed)
    do(ed, "T.select('c11', 1, 1)")
    m = ed.page.mouse
    m.move(*ed.js("T.cell('c11')"))
    m.down()
    m.move(*ed.js("T.cell('c22')"), steps=4)
    do(ed, REDRAW)
    m.move(*ed.js("T.cell('c33')"), steps=4)
    m.up()
    ed.press('Backspace')
    settle(ed)
    eq(ed.js('T.cells()'), ['//', '//', '//'])


@test(backends=['wasm'])
def a_column_border_is_dragged_on_in_a_table_that_was_drawn_anew(ed):
    begin(ed)
    do(ed, "T.select('c11', 1, 1)")
    before = widths(ed)
    x, y = ed.js("(() => { const r = document.querySelector('#editor td').getBoundingClientRect(); return [r.right, r.top + r.height / 2]; })()")
    m = ed.page.mouse
    m.move(x - 1, y)
    ed.page.wait_for_selector('.tpw-col-handle:not([hidden])')
    m.down()
    m.move(x + 30, y, steps=3)
    do(ed, REDRAW)
    m.move(x + 60, y, steps=3)
    shown = widths(ed)
    assert shown[0] > before[0] + 50, 'the drag shows'
    m.up()
    settle(ed)
    assert all(abs(a - b) <= 1 for a, b in zip(widths(ed), shown)), (widths(ed), shown)


# --- the window gets narrow

@test
def a_palette_stays_open_when_the_toolbar_folds(ed):
    begin(ed)
    do(ed, "T.select('gamma')")
    ed.page.focus('[data-cmd=color]')
    ed.press('Enter')
    ed.press('ArrowDown')
    was = ed.js('document.activeElement.dataset.value')
    ed.page.set_viewport_size({'width': 700, 'height': 800})
    settle(ed)
    eq(ed.js('document.activeElement.dataset.value'), was)
    ed.press('Enter')
    settle(ed)
    eq(ed.js("Boolean(document.querySelector('#editor [style*=color]'))"), True)
    do(ed, "T.select('delta')")
    ed.page.set_viewport_size({'width': 1300, 'height': 800})
    settle(ed)
    ed.page.focus('[data-cmd=bold]')
    ed.page.set_viewport_size({'width': 420, 'height': 800})
    settle(ed)
    eq(ed.js('document.activeElement.dataset.cmd'), 'bold')


if __name__ == '__main__':
    run()
