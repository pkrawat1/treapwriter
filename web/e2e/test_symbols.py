"""The special characters: found by name, typed as the keyboard would."""
from harness import test, eq, run
from test_breaks import doc

PICKER = '.tpw-symbols'
FOCUSED = "document.activeElement.getAttribute('aria-label')"
SHOWN = "[...document.querySelectorAll('.tpw-symbols-grid button')].filter((b) => b.offsetParent).map((b) => b.textContent)"


def opened(ed):
    ed.js("tpw.ed.ui.symbols.open()")


@test
def by_name_and_enter(ed):
    doc(ed, ['a word', 'end'])
    ed.caret('a word', 1)
    if not ed.page.locator('[data-cmd=break]').is_visible():
        ed.page.click('[data-cmd=more]')
    ed.page.click('[data-cmd=break]')
    ed.page.click('.tpw-tb-choice >> text=Special character')
    eq(ed.js(FOCUSED), 'Search by name')
    ed.type('eur')
    eq(ed.js(SHOWN), ['\u20ac'])
    ed.press('Enter')
    eq(ed.page.locator(PICKER).is_visible(), False)
    ed.type('5')
    eq(ed.texts(), ['a\u20ac5 word', 'end'])
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(ed.texts(), ['a word', 'end'], 'typing and the character are a step each')
    ed.press('Shift+Mod+z')
    eq(ed.texts(), ['a\u20ac word', 'end'])


@test
def those_used_lately_are_first(ed):
    doc(ed, ['x'])
    ed.caret('x', 1)
    for name in ('small', 'greek'):
        opened(ed)
        ed.type(name)
        eq(ed.js(SHOWN), [])
        ed.press('Escape')
    for name in ('omega', 'em dash', 'omega'):
        opened(ed)
        ed.type(name)
        ed.press('Enter')
    eq(ed.texts(), ['x\u03c9\u2014\u03c9'])
    opened(ed)
    eq(ed.js(SHOWN)[:3], ['\u03c9', '\u2014', '\u2013'])
    eq(ed.js("tpw.ed.ui.symbols.recent"), ['\u03c9', '\u2014'])
    # By its code, or by the character itself, and once.
    ed.type('U+03A9')
    eq(ed.js(SHOWN), ['\u03a9'])
    ed.press('Mod+a')
    ed.type('\u03c9')
    eq(ed.js(SHOWN), ['\u03c9'])


@test
def the_arrows_walk_the_grid(ed):
    doc(ed, ['x'])
    ed.caret('x', 1)
    opened(ed)
    ed.press('ArrowDown')
    eq(ed.js(FOCUSED), 'en dash')
    ed.press('ArrowRight')
    eq(ed.js(FOCUSED), 'em dash')
    ed.press('ArrowDown')
    below = ed.js(FOCUSED)
    assert below not in ('en dash', 'em dash', 'ellipsis'), below
    ed.press('ArrowUp')
    eq(ed.js(FOCUSED), 'em dash')
    ed.press('End')
    eq(ed.js(FOCUSED), 'capital I with dot above')
    ed.press('Home')
    ed.press('ArrowUp')
    eq(ed.js(FOCUSED), 'Search by name')
    ed.press('Tab')
    ed.press('Enter')
    eq(ed.texts(), ['x\u2013'])
    opened(ed)
    ed.press('Escape')
    ed.type('!')
    eq(ed.texts(), ['x\u2013!'], 'Escape goes back to the text')


@test
def it_takes_the_format_and_the_place_of_what_is_selected(ed):
    doc(ed, ['one two', 'end'])
    ed.caret('one two', 3)
    ed.press('Mod+b')
    opened(ed)
    ed.type('degree')
    ed.press('Enter')
    eq(ed.js("[...document.querySelectorAll('.tpw-dom p')][0].querySelector('strong, b, [style*=\"font-weight\"]')?.textContent"), '\u00b0')
    ed.js("(() => { const s = tpw.view.index.leafAt(tpw.view.getSelection().head).start; tpw.view.setSelection(s + 5, s + 8); })()")
    opened(ed)
    ed.type('inf')
    ed.page.click(f'{PICKER} button[aria-label="infinity"]')
    eq(ed.texts(), ['one\u00b0 \u221e', 'end'])
    ed.press('Mod+z')
    eq(ed.texts(), ['one\u00b0 two', 'end'])


@test
def a_suggestion_while_suggesting_and_nothing_when_locked(ed):
    doc(ed, ['word'])
    ed.caret('word', 4)
    ed.js("tpw.view.setMode('suggest')")
    opened(ed)
    ed.type('euro')
    ed.press('Enter')
    eq(ed.js("document.querySelector('.tpw-dom ins')?.textContent"), '\u20ac')
    ed.js("tpw.suggestions.rejectAll()")
    eq(ed.texts(), ['word'])
    opened(ed)
    ed.js("tpw.view.setReadOnly(true)")
    eq(ed.page.locator(PICKER).is_visible(), False)
    eq(ed.js("tpw.ed.ui.symbols.open()"), False)
    eq(ed.js("import('/src/index.js').then((m) => m.typeText(tpw.view, 'x'))"), False)


if __name__ == '__main__':
    run()
