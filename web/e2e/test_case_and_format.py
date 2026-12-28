"""Copy formatting and change case: with the keys and the toolbar, undone,
suggested, in cells, with peers and without a toolbar."""
from harness import test, eq, run
from test_breaks import doc
from test_collab import open_collab, place, texts as texts_of, wait_converged
from test_images import text_point

BOLD, ITALIC = 1, 2


def pick(ed, text, a, b, to=None):
    """Selects from `a` in the block that starts with `text` to `b` in it, or in that of `to`."""
    r = ed.leaf(text)
    end = ed.leaf(to) if to else r
    ed.js("([a, b]) => { tpw.view.focus(); tpw.view.setSelection(a, b); }", [r['start'] + a, end['start'] + (end['len'] if b is None else b)])


def style(ed, key, value):
    ed.js("([key, value]) => tpw.view.command((ctx, from, to, sel) => { ctx.editor.setMarkAttr(from, to, key, value, ctx.author, ctx.now()); return sel; })", [key, value])


def runs(ed, text):
    """[text, marks, attrs] for each stretch of the block that starts with `text`."""
    return ed.js("""(t) => {
      const r = tpw.view.index.leavesIn(0, tpw.editor.len()).find((r) => r.text.startsWith(t));
      const out = [];
      let off = 0;
      for (const [len, , marks, attrs] of r.spans) {
        const s = r.text.slice(off, off + len);
        off += len;
        const last = out[out.length - 1];
        if (!s) continue;
        const a = Object.fromEntries(Object.entries(attrs ?? {}).sort());
        if (last && last[1] === marks && JSON.stringify(last[2]) === JSON.stringify(a)) last[0] += s;
        else out.push([s, marks, a]);
      }
      return out;
    }""", text)


def block(ed, text):
    return ed.js("(t) => { const r = tpw.view.index.leavesIn(0, tpw.editor.len()).find((r) => r.text.startsWith(t)); return [r.kind, r.attrs]; }", text)


def selected(ed):
    return ed.js("(() => { const { from, to } = tpw.view.selectionRanges()[0]; return tpw.view.index.leavesIn(from, to).map((r) => r.text.slice(Math.max(0, from - r.start), to - r.start)).join('|'); })()")


def tool(ed, cmd):
    if not ed.page.locator(f'[data-cmd={cmd}]').is_visible():
        ed.page.click('[data-cmd=more]')
    return ed.page.locator(f'[data-cmd={cmd}]')


def middle_of(at):
    b = at.bounding_box()
    return b['x'] + b['width'] / 2, b['y'] + b['height'] / 2


def drag_over(ed, text, a, b):
    m = ed.page.mouse
    m.move(*text_point(ed, text, a))
    m.down()
    m.move(*text_point(ed, text, b), steps=5)
    m.up()
    ed.page.wait_for_timeout(100)


def source(ed):
    """'src' red and bold in a link with a comment, in a centred heading, over plain text."""
    doc(ed, [[1, 'src rest'], 'plain text here', 'more of it'])
    pick(ed, 'src', 0, 3)
    ed.press('Mod+b')
    for key, value in [['color', '#ff0000'], ['link', 'https://a.example/'], ['comment', 'c1']]:
        style(ed, key, value)
    ed.press('Mod+Shift+e')


@test
def keys_copy_how_text_looks_and_nothing_else(ed):
    source(ed)
    pick(ed, 'src', 1, 1)
    ed.press('Mod+Alt+c')
    pick(ed, 'plain', 6, 10)
    ed.press('Mod+Alt+v')
    eq(runs(ed, 'plain'), [['plain ', 0, {}], ['text', BOLD, {'color': '#ff0000'}], [' here', 0, {}]])
    eq(block(ed, 'plain'), [0, {}], 'a caret takes no paragraph format')
    eq(selected(ed), 'text')
    ed.press('Mod+z')
    eq(runs(ed, 'plain'), [['plain text here', 0, {}]], 'one step')
    # Over text with a format of its own, which goes, but not what it links to.
    pick(ed, 'plain', 0, 1)
    ed.press('Mod+Alt+c')
    pick(ed, 'src', 0, 3)
    ed.press('Mod+Alt+v')
    eq(runs(ed, 'src')[0], ['src', 0, {'comment': 'c1', 'link': 'https://a.example/'}])


@test
def whole_paragraphs_bring_their_own_format(ed):
    source(ed)
    pick(ed, 'src', 0, None)
    ed.press('Mod+Alt+c')
    pick(ed, 'plain', 0, None, 'more')
    ed.press('Mod+Alt+v')
    for text in ('plain', 'more'):
        eq(block(ed, text), [1, {'align': 'center'}])
        eq(runs(ed, text)[0][1:], [BOLD, {'color': '#ff0000'}])
    ed.press('Mod+z')
    eq([block(ed, 'plain'), block(ed, 'more'), runs(ed, 'more')], [[0, {}], [0, {}], [['more of it', 0, {}]]])


@test
def at_a_caret_it_waits_for_typing(ed):
    source(ed)
    pick(ed, 'src', 1, 1)
    ed.press('Mod+Alt+c')
    ed.caret('plain', None)
    ed.press('Mod+Alt+v')
    ed.type('X')
    eq(runs(ed, 'plain')[-1], ['X', BOLD, {'color': '#ff0000'}])


@test
def the_button_is_for_one_selection(ed):
    source(ed)
    pick(ed, 'src', 1, 1)
    tool(ed, 'copy-format').click()
    eq(ed.js("[...document.querySelectorAll('[data-cmd=copy-format]')].map((b) => b.getAttribute('aria-pressed'))"), ['true'])
    drag_over(ed, 'plain', 0, 5)
    eq(runs(ed, 'plain')[0], ['plain', BOLD, {'color': '#ff0000'}])
    eq(ed.js("document.querySelector('[data-cmd=copy-format]').getAttribute('aria-pressed')"), 'false')
    drag_over(ed, 'more', 0, 4)
    eq(runs(ed, 'more'), [['more of it', 0, {}]])
    # With the keys: once Shift is up, not at the first letter.
    pick(ed, 'src', 1, 1)
    tool(ed, 'copy-format').click()
    ed.caret('more', 0)
    ed.kb.down('Shift')
    for _ in range(4):
        ed.kb.press('ArrowRight')
    eq(runs(ed, 'more'), [['more of it', 0, {}]])
    ed.kb.up('Shift')
    eq(runs(ed, 'more')[0], ['more', BOLD, {'color': '#ff0000'}])


@test
def a_double_click_keeps_it_on(ed):
    source(ed)
    for stop in ('Escape', 'press'):
        pick(ed, 'src', 1, 1)
        ed.page.mouse.dblclick(*middle_of(tool(ed, 'copy-format')))
        drag_over(ed, 'plain', 0, 5)
        drag_over(ed, 'more', 0, 4)
        eq([runs(ed, 'plain')[0][0], runs(ed, 'more')[0][0]], ['plain', 'more'])
        if stop == 'Escape':
            ed.press('Escape')
        else:
            tool(ed, 'copy-format').click()
        eq(ed.js("document.querySelector('[data-cmd=copy-format]').getAttribute('aria-pressed')"), 'false', stop)
        drag_over(ed, 'more', 5, 7)
        eq(runs(ed, 'more')[1:], [[' of it', 0, {}]], stop)
        ed.press('Mod+z')
        ed.press('Mod+z')
        eq(runs(ed, 'plain'), [['plain text here', 0, {}]])


@test
def undo_works_while_it_is_kept_on(ed):
    source(ed)
    pick(ed, 'src', 1, 1)
    ed.page.mouse.dblclick(*middle_of(tool(ed, 'copy-format')))
    drag_over(ed, 'plain', 0, 5)
    drag_over(ed, 'more', 0, 4)
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq([runs(ed, 'plain'), runs(ed, 'more')], [[['plain text here', 0, {}]], [['more of it', 0, {}]]])
    # Typing in between does not stop it for a selection made with the keys.
    ed.caret('more', 4)
    ed.type('x')
    for _ in range(3):
        ed.press('Shift+ArrowLeft')
    eq(runs(ed, 'morex')[1][:2], ['rex', BOLD])


@test
def copied_formatting_is_suggested(ed):
    source(ed)
    pick(ed, 'src', 0, None)
    ed.press('Mod+Alt+c')
    ed.js("tpw.view.setMode('suggest')")
    pick(ed, 'plain', 0, None)
    ed.press('Mod+Alt+v')
    eq(block(ed, 'plain')[0], 1)
    ed.page.wait_for_selector('.tpw-suggestions button, .tpw-card button')
    eq(ed.js("tpw.suggestions.list().length"), 1, 'one suggestion')
    ed.js("tpw.suggestions.rejectAll()")
    eq([block(ed, 'plain'), runs(ed, 'plain')], [[0, {}], [['plain text here', 0, {}]]])


@test
def shift_f3_goes_round(ed):
    doc(ed, ['say Hello wORLD now', 'stra\u00dfe'])
    pick(ed, 'say', 4, 15)
    seen = []
    for _ in range(4):
        ed.press('Shift+F3')
        seen.append(selected(ed))
    eq(seen, ['HELLO WORLD', 'hello world', 'Hello World', 'HELLO WORLD'])
    for _ in range(4):
        ed.press('Mod+z')
    eq(ed.texts()[0], 'say Hello wORLD now')
    # The word at the caret, which stays where it is.
    ed.caret('say', 1)
    ed.press('Shift+F3')
    eq(ed.texts()[0], 'Say Hello wORLD now')
    ed.type('x')
    eq(ed.texts()[0], 'Sxay Hello wORLD now')
    # Two letters for one, and one again.
    pick(ed, 'stra', 0, None)
    seen = []
    for _ in range(3):
        ed.press('Shift+F3')
        seen.append(selected(ed))
    eq(seen, ['Stra\u00dfe', 'STRASSE', 'stra\u00dfe'])


@test
def case_keeps_formats_links_and_comments(ed):
    source(ed)
    before = runs(ed, 'src')
    pick(ed, 'src', 1, 5, 'plain')
    tool(ed, 'case').click()
    ed.page.click('[data-choice=case-upper]')
    eq(ed.texts(), ['sRC REST', 'PLAIN text here', 'more of it'])
    eq(selected(ed), 'RC REST|PLAIN')
    eq([r[1:] for r in runs(ed, 'sRC')], [r[1:] for r in before])
    ed.press('Mod+z')
    eq([ed.texts(), runs(ed, 'src')], [['src rest', 'plain text here', 'more of it'], before], 'one step')
    ed.press('Mod+Shift+z')
    eq(ed.texts()[0], 'sRC REST')


@test
def case_goes_by_the_language_of_the_page(ed):
    doc(ed, ['istanbul'])
    ed.js("tpw.view.root.parentNode.setAttribute('lang', 'tr')")
    ed.press('Shift+F3')
    eq(ed.texts(), ['\u0130stanbul'])


@test
def case_in_cells(ed):
    doc(ed, ['before', 'after'])
    ed.caret('before', None)
    ed.js('tpw.view.insertTable(2, 2)')
    for word in ('stra\u00dfe', 'two', 'three', 'four'):
        ed.type(word)
        if word != 'four':
            ed.press('Tab')
    ed.js("""(() => {
      const v = tpw.view;
      const at = (t) => v.index.leavesIn(0, v.editor.len()).find((r) => r.text === t).start;
      v.cells.select(at('stra\u00dfe'), at('three'));
    })()""")
    for want in ('Stra\u00dfe Three', 'STRASSE THREE', 'stra\u00dfe three'):
        ed.press('Shift+F3')
        a, b = want.split(' ')
        texts = [t for t in ed.texts() if t]
        assert a in texts and b in texts and 'two' in texts and 'four' in texts, texts
        eq(ed.js('tpw.view.cells.active && tpw.view.selectionRanges().length'), 2)


@test
def case_is_suggested(ed):
    doc(ed, ['say hello world now'])
    ed.js("tpw.view.setMode('suggest')")
    pick(ed, 'say', 4, 15)
    ed.press('Shift+F3')
    eq(ed.texts(), ['say hello worldHello World now'])
    eq(ed.js("tpw.suggestions.list().length"), 1)
    ed.press('Shift+F3')
    eq(ed.texts(), ['say hello worldHELLO WORLD now'])
    ed.press('Shift+F3')
    eq(ed.texts(), ['say hello world now'], 'back to what it was')
    eq(ed.js("tpw.suggestions.list().length"), 0)
    eq(selected(ed), 'hello world')
    ed.press('Shift+F3')
    ed.js("tpw.suggestions.acceptAll()")
    eq(ed.texts(), ['say Hello World now'])


@test
def suggested_case_keeps_formats_links_and_comments(ed):
    source(ed)
    before = runs(ed, 'src')
    ed.js("tpw.view.setMode('suggest')")
    pick(ed, 'src', 0, None)
    ed.press('Shift+F3')
    eq(ed.texts()[0], 'srcSrc restRest')
    ed.js("tpw.suggestions.acceptAll()")
    eq(runs(ed, 'Src'), [['Src'] + before[0][1:], [' Rest', 0, {}]])
    ed.js("tpw.view.setMode('edit')")
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(runs(ed, 'src'), before)


@test
def neither_works_in_a_locked_document(ed):
    doc(ed, ['one two', 'three'])
    pick(ed, 'one', 0, 3)
    ed.press('Mod+b')
    tool(ed, 'copy-format').click()
    ed.js('tpw.view.setReadOnly(true)')
    eq(ed.js("['copy-format', 'case'].map((c) => document.querySelector(`[data-cmd=${c}]`).disabled)"), [True, True])
    drag_over(ed, 'three', 0, 4)
    ed.press('Shift+F3')
    ed.press('Mod+Alt+v')
    eq([ed.texts(), runs(ed, 'three')], [['one two', 'three'], [['three', 0, {}]]])


@test
def a_peer_types_in_a_word_that_changes(ed):
    p = open_collab(ed.page, ed.backend, 'latency=400')
    place(p, 'alice', 'Each ', 0, 11)
    p.keyboard.press('Shift+F3')
    place(p, 'bob', 'Each ', 2)
    p.keyboard.type('zz')
    wait_converged(p)
    after = [t for t in texts_of(p, 'alice') if t[:1] == 'E'][0]
    eq(after, [t for t in texts_of(p, 'bob') if t[:1] == 'E'][0])
    assert 'zz' in after and 'COLUMN' in after, after


if __name__ == '__main__':
    run()
