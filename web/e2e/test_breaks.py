"""Page breaks and horizontal lines: put in, typed around, taken out, moved,
undone, suggested and printed."""
import sys

from harness import test, eq, run, MOD, FIREFOX
from pdf import page_texts
from test_collab import open_collab, place, texts as texts_of, wait_converged
from test_images import drag, middle, text_point

PB = '![Page break](tpw:page-break)'
HR = '![Horizontal line](tpw:line)'
SHORT = {PB: '[page]', HR: '[line]'}
MAC = sys.platform == 'darwin'


def doc(ed, lines, query=''):
    """Replaces the document with `lines`, each a text or [kind, text]."""
    ed.open(query)
    ed.js("""(lines) => {
      const e = tpw.editor;
      lines = lines.map((l) => (Array.isArray(l) ? l : [0, l]));
      e.load(lines.map((l) => l[1]).join('\\n'), 0);
      const leaves = tpw.view.index.rowsBetween(0, e.blockCount()).filter((r) => r.leaf);
      lines.forEach(([kind], i) => {
        if (kind) e.setBlockKind(leaves[i].start, leaves[i].start, kind, 0, 0);
      });
      tpw.view.refresh();
      tpw.view.focus();
      tpw.view.setCaret(leaves[0].start);
    }""", lines)
    return ed


def shown(ed):
    return [SHORT.get(t, t) for t in ed.texts()]


def at(ed):
    """The text of the caret's block and how far into it the caret is."""
    return ed.js("""(() => {
      const { anchor, head } = tpw.view.getSelection();
      const r = tpw.view.index.leafAt(head);
      return [r.atom ? r.atom.type : r.text, anchor - r.start, head - r.start];
    })()""")


def choose(ed, item):
    if not ed.page.locator('[data-cmd=break]').is_visible():
        ed.page.click('[data-cmd=more]')
    ed.page.click('[data-cmd=break]')
    ed.page.click(f'[data-choice={item}]')


@test
def mod_enter_starts_a_page_and_typing_goes_on_there(ed):
    doc(ed, ['one two', 'next'])
    ed.caret('one', 3)
    ed.press('Mod+Enter')
    eq(shown(ed), ['one', '[page]', ' two', 'next'], 'in the middle')
    eq(at(ed), [' two', 0, 0])
    ed.type('X')
    eq(shown(ed), ['one', '[page]', 'X two', 'next'])
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(shown(ed), ['one two', 'next'], 'one step')
    eq(at(ed), ['one two', 3, 3])
    ed.press('Mod+Shift+z')
    eq(shown(ed), ['one', '[page]', ' two', 'next'], 'redone')

    doc(ed, ['one', 'next'])
    ed.caret('one', None)
    ed.press('Mod+Enter')
    eq(shown(ed), ['one', '[page]', 'next'], 'at the end no empty paragraph is left')
    eq(at(ed), ['next', 0, 0])

    doc(ed, ['one', 'next'])
    ed.caret('one', 0)
    ed.press('Mod+Enter')
    eq(shown(ed), ['[page]', 'one', 'next'], 'at the start')
    eq(at(ed), ['one', 0, 0])

    doc(ed, [[1, 'Title']])
    ed.caret('Title', None)
    ed.press('Mod+Enter')
    ed.type('Text')
    eq([[k, SHORT.get(t, t)] for k, t, _ in ed.leaves()], [[1, 'Title'], [0, '[page]'], [0, 'Text']], 'last in the document')


@test
def mod_enter_keeps_what_it_did(ed):
    doc(ed, [[14, 'task'], [8, 'code']])
    ed.caret('task', 2)
    ed.press('Mod+Enter')
    eq(ed.js("tpw.view.index.leafAt(tpw.view.getSelection().head).attrs.checked"), 'true')
    ed.caret('code', 2)
    ed.press('Mod+Enter')
    eq(ed.leaves()[1][:2], [8, 'code'])
    eq(PB in ed.texts(), False)
    ed.open()
    before = ed.texts()
    cell = ed.js("(() => { const r = tpw.view.leaves.find((r) => r.depth > 0 && r.len); tpw.view.focus(); tpw.view.setCaret(r.start); return r.text; })()")
    assert cell
    ed.press('Mod+Enter')
    eq(PB in ed.texts(), False, 'no page ends inside a table')
    assert len(ed.texts()) >= len(before)


@test
def three_hyphens_and_enter_are_a_line(ed):
    doc(ed, ['above', '', 'below'])
    ed.js("tpw.view.setCaret(tpw.view.leaves[1].start)")
    ed.type('---')
    eq(shown(ed), ['above', '---', 'below'], 'the hyphens wait')
    ed.press('Enter')
    eq(shown(ed), ['above', '[line]', '', 'below'])
    ed.type('go on')
    eq(shown(ed), ['above', '[line]', 'go on', 'below'])
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(shown(ed), ['above', '---', 'below'], 'undo brings back what was typed')
    eq(at(ed), ['---', 3, 3])
    ed.press('Enter')
    eq(shown(ed), ['above', '[line]', '', 'below'])
    ed.press('Backspace')
    eq(shown(ed), ['above', '---', 'below'], 'and so does Backspace right after')
    ed.type('- x')
    eq(ed.texts()[1], '---- x')

    doc(ed, ['', 'x'])
    for typed, want in [('--a', '\u2013a'), ('---a', '\u2014a'), ('--- a', '\u2014 a'), ('-->', '\u2192'), ('a -- b', 'a \u2013 b'), ('a---b', 'a\u2014b')]:
        ed.js("tpw.view.setCaret(tpw.view.leaves[0].start)")
        ed.type(typed)
        eq(ed.texts()[0], want, f'dashes in {typed}')
        ed.js("(() => { const r = tpw.view.leaves[0]; tpw.view.setSelection(r.start, r.start + r.len); })()")
        ed.press('Backspace')

    doc(ed, [[8, '---'], [1, '---'], [0, 'a ---']])
    for i in range(3):
        ed.js("(i) => { const r = tpw.view.leaves[i * 2]; tpw.view.setCaret(r.start + r.len); }", i)
        ed.press('Enter')
    eq(HR in ed.texts(), False, 'not in code, a heading or behind text')


@test
def the_menu_puts_in_either(ed):
    doc(ed, ['one two', 'next'])
    ed.caret('one', 3)
    choose(ed, 'line')
    eq(shown(ed), ['one', '[line]', ' two', 'next'])
    ed.type('X')
    eq(shown(ed), ['one', '[line]', 'X two', 'next'], 'the text has the keyboard')
    choose(ed, 'page-break')
    eq(shown(ed), ['one', '[line]', 'X', '[page]', ' two', 'next'])
    # A selected one stays, and the next goes behind it.
    ed.page.click('.tpw-page-break')
    eq(at(ed), ['page-break', 0, len(PB)])
    choose(ed, 'line')
    eq(shown(ed), ['one', '[line]', 'X', '[page]', '[line]', ' two', 'next'])


@test
def keys_go_over_it_as_over_a_picture(ed):
    doc(ed, ['one', PB, 'two'])
    ed.caret('one', None)
    ed.press('ArrowRight')
    eq(at(ed)[0], 'page-break')
    ed.press('ArrowRight')
    ed.press('ArrowRight') if at(ed)[0] == 'page-break' else None
    eq(at(ed)[0], 'two')
    ed.caret('one', None)
    ed.press('ArrowDown')
    ed.press('ArrowDown') if at(ed)[0] == 'page-break' else None
    eq(at(ed)[0], 'two')
    ed.caret('one', 1)
    ed.press('Shift+ArrowDown')
    ed.press('Shift+ArrowDown')
    sel = ed.sel()
    assert sel['head'] > ed.leaf(PB)['start'], sel
    ed.caret('two', 0)
    ed.press('Backspace')
    if PB in ed.texts():
        eq(sorted(at(ed)[1:]), [0, len(PB)], 'selected first')
        ed.press('Backspace')
    eq(shown(ed), ['one', '', 'two'], 'its paragraph stays, as that of a picture does')
    ed.press('Mod+z')
    eq(shown(ed), ['one', '[page]', 'two'])
    ed.caret('one', None)
    ed.press('Delete')
    if PB in ed.texts():
        ed.press('Delete')
    eq(shown(ed), ['one', '', 'two'])


@test
def typing_goes_on_before_the_first_and_after_the_last(ed):
    for src in (PB, HR):
        doc(ed, [src])
        ed.js("tpw.view.setCaret(tpw.view.leaves[0].start)")
        ed.type('a')
        ed.js("(() => { const r = tpw.view.leaves[1]; tpw.view.setCaret(r.start + r.len); })()")
        ed.type('b')
        eq(shown(ed), ['a', SHORT[src], 'b'])
        ed.js("(() => { const r = tpw.view.leaves[1]; tpw.view.setCaret(r.start + r.len); })()")
        ed.press('Enter')
        ed.type('c')
        eq(shown(ed), ['a', SHORT[src], 'c', 'b'])


@test
def cut_and_paste_carry_it(ed):
    doc(ed, ['one', PB, HR, 'two'])
    ed.js("(() => { const l = tpw.view.leaves; tpw.view.setSelection(l[0].start, l[3].start + l[3].len); })()")
    ed.press('Mod+c')
    ed.caret('two', None)
    ed.press('Enter')
    ed.press('Mod+v')
    eq(shown(ed), ['one', '[page]', '[line]', 'two', 'one', '[page]', '[line]', 'two'])


@test
def a_drag_moves_it_but_not_into_a_cell(ed):
    doc(ed, ['one', PB, 'two', 'three'])
    ed.js("(() => { const r = tpw.view.leaves[3]; tpw.view.setCaret(r.start + r.len); tpw.view.insertTable(2, 2); })()")
    cell = middle(ed, '#editor table td')
    drag(ed, middle(ed, '.tpw-page-break'), cell)
    eq(shown(ed)[:4], ['one', '[page]', 'two', 'three'], 'a cell takes none')
    x, y = text_point(ed, 'two', 1)
    drag(ed, middle(ed, '.tpw-page-break'), [x, y + 6])
    eq(shown(ed)[:4], ['one', 'two', '[page]', 'three'])
    ed.press('Mod+z')
    eq(shown(ed)[:4], ['one', '[page]', 'two', 'three'])


@test
def suggested_it_can_be_taken_or_refused(ed):
    for item, src, words in [('page-break', PB, 'page break'), ('line', HR, 'horizontal line')]:
        doc(ed, ['one two', 'next'])
        ed.js("tpw.view.setMode('suggest')")
        ed.caret('one', 3)
        choose(ed, item)
        eq(shown(ed), ['one', SHORT[src], ' two', 'next'])
        ed.page.wait_for_function("document.querySelectorAll('.tpw-sug-card').length > 0")
        cards = ed.js("[...document.querySelectorAll('.tpw-sug-card')].map((c) => c.innerText.toLowerCase())")
        assert any(f'add {words}' in c for c in cards), cards
        ed.js("tpw.suggestions.rejectAll()")
        eq(shown(ed), ['one two', 'next'], 'refused')
        ed.caret('one', 3)
        choose(ed, item)
        ed.js("tpw.suggestions.acceptAll()")
        eq(shown(ed), ['one', SHORT[src], ' two', 'next'], 'taken')
        ed.js("(() => { const r = tpw.view.leaves[1]; tpw.view.setSelection(r.start, r.start + r.len); })()")
        ed.press('Delete')
        eq(shown(ed), ['one', SHORT[src], ' two', 'next'], 'struck, not gone')
        cards = ed.js("tpw.view.leaves[1].attrs.del")
        assert cards
        ed.js("tpw.suggestions.rejectAll()")
        eq(ed.js("tpw.view.leaves[1].attrs.del ?? null"), None)
        ed.js("(() => { const r = tpw.view.leaves[1]; tpw.view.setSelection(r.start, r.start + r.len); })()")
        ed.press('Delete')
        ed.js("tpw.suggestions.acceptAll()")
        eq(SHORT[src] in shown(ed), False)


@test
def three_hyphens_can_be_suggested(ed):
    doc(ed, ['above', ''])
    ed.js("tpw.view.setMode('suggest')")
    ed.js("tpw.view.setCaret(tpw.view.leaves[1].start)")
    ed.type('---')
    ed.press('Enter')
    ed.type('more')
    eq(shown(ed), ['above', '[line]', 'more'])
    ed.js("tpw.suggestions.rejectAll()")
    eq(ed.texts()[0], 'above')
    eq(HR in ed.texts(), False)


@test
def a_document_no_one_may_write_in_takes_none(ed):
    doc(ed, ['one', PB, 'two'])
    ed.caret('one', None)
    ed.js("tpw.view.setReadOnly(true)") if ed.js("typeof tpw.view.setReadOnly") == 'function' else ed.js("tpw.view.setMode('view')")
    ed.press('Mod+Enter')
    eq(shown(ed), ['one', '[page]', 'two'])
    ed.js("document.querySelector('[data-cmd=break]').click()")
    eq(ed.js("[...document.querySelectorAll('[data-choice]')].filter((b) => !b.disabled).map((b) => b.dataset.choice)"), ['outline', 'versions'])
    ed.page.click('.tpw-page-break')
    ed.press('Delete')
    eq(shown(ed), ['one', '[page]', 'two'])


@test
def a_screen_reader_is_told(ed):
    doc(ed, ['one', PB, HR, 'two'])
    eq(ed.js("[...document.querySelectorAll('[data-tpw-atom]')].map((e) => [e.getAttribute('role'), e.getAttribute('aria-label')])"),
       [['separator', 'Page break'], ['separator', 'Horizontal line']])
    ed.caret('two', 0)
    ed.press('Mod+Enter')
    ed.page.wait_for_function("[...document.querySelectorAll('[aria-live], [role=status]')].some((e) => /Page break added/.test(e.textContent))")


@test
def on_paper_it_is_a_new_page_and_nothing_else(ed):
    doc(ed, ['first page', PB, 'second page', HR, 'still second', PB, 'third page'])
    if FIREFOX:
        return
    pages = page_texts(ed.page.pdf(format='A4'))
    eq([p.split('\n')[0].strip() for p in pages], ['first page', 'second page', 'third page'])
    eq(any('Page break' in p for p in pages), False)
    ed.page.emulate_media(media='print')
    eq(ed.js("""[...document.querySelectorAll('.tpw-atom-block')].map((p) => Math.round(p.getBoundingClientRect().height) === 0)"""), [True, False, True])


@test
def two_writers_at_the_same_place(ed):
    p = open_collab(ed.page, ed.backend, 'latency=400')
    place(p, 'alice', 'Each ', 11)
    p.keyboard.press(f'{MOD}+Enter')
    p.keyboard.type('Alice ')
    place(p, 'bob', 'Each ', 11)
    p.keyboard.press(f'{MOD}+Enter')
    place(p, 'bob', 'Each ', 4)
    p.keyboard.type('Bob')
    eq(PB in texts_of(p, 'alice') and PB in texts_of(p, 'bob'), True)
    wait_converged(p)
    after = texts_of(p, 'alice')
    eq(after, texts_of(p, 'bob'))
    eq(after.count(PB), 2)
    eq([t for t in after if 'tpw:' in t and t != PB], [], 'no text ran into one')
    assert any('EachBob' in t for t in after) and any('Alice ' in t for t in after), after
    # One strikes it out while the other types behind it.
    p.evaluate("(src) => { const v = tpwc.clients.get('alice').view; const r = v.leaves.find((r) => r.text === src); v.focus(); v.setSelection(r.start, r.start + r.len); }", PB)
    p.keyboard.press('Delete')
    p.evaluate("(src) => { const v = tpwc.clients.get('bob').view; const r = v.leaves.find((r) => r.text === src); v.focus(); v.setCaret(r.start + r.len); }", PB)
    p.keyboard.type('behind')
    wait_converged(p)
    after = texts_of(p, 'alice')
    eq(after.count(PB), 1)
    eq('behind' in after, True, after)


@test
def a_file_has_them_and_not_their_names(ed):
    toc = '![Table of contents](tpw:toc)'
    lines = [toc, [1, 'Head'], 'one', PB, 'two', HR, 'three']
    doc(ed, lines)
    # A break that is suggested is one in the file too.
    ed.js("tpw.view.setMode('suggest')")
    ed.caret('three', 0)
    ed.press('Mod+Enter')
    ed.js("tpw.view.setMode('edit')")
    texts = "tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => b.text)"
    want = [toc, 'Head', 'one', PB, 'two', HR, PB, 'three']
    eq(ed.js(texts), want)
    md, html = ed.js('tpwExport.toMarkdown()'), ed.js('tpwExport.toHtml()')
    assert '[image' not in md and '[image' not in html, (md, html)
    assert html.count('break-after:page') == 2 and '<hr' in html and 'Head</a>' in html, html
    assert '\n---\n' in md, md
    back = ed.js("""async () => {
      const bytes = await tpwExport.toDocx();
      await tpwExport.importFile(new File([bytes], 'breaks.docx'), { replace: true });
      const e = tpw.editor;
      return [e.blocks(0, e.blockCount()).map((b) => b.text), e.blocks(0, e.blockCount()).map((b) => Object.keys(b.attrs ?? {}).filter((k) => k === 'ins').length)];
    }""")
    eq(back, [want, [0, 0, 0, 0, 0, 0, 1, 0]])


@test
def a_comment_on_one_names_it(ed):
    doc(ed, ['one', PB, 'two'])
    ed.page.click('.tpw-page-break')
    ed.js('tpw.comments.beginComment()')
    ed.type('Why here?')
    ed.press('Mod+Enter')
    ed.page.wait_for_function("/Why here/.test(document.querySelector('.tpw-comments')?.innerText ?? '')")
    text = ed.js("document.querySelector('.tpw-comments').innerText")
    assert 'Page break' in text and 'tpw:' not in text, text


if __name__ == '__main__':
    run()
