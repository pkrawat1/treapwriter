"""The outline beside the page: what it lists, where the reader is, and going to
a heading by mouse and by key."""
from harness import test, eq, run
from test_breaks import doc
from test_headings import STORY, chosen

ITEMS = "[...document.querySelectorAll('.tpw-outline [role=treeitem]')].map((e) => [e.textContent, +e.getAttribute('aria-level')])"
CURRENT = "document.querySelector('.tpw-outline [aria-current]')?.textContent ?? null"


def button(ed):
    if not ed.page.locator('[data-cmd=break]').is_visible():
        ed.page.click('[data-cmd=more]')
    ed.page.click('[data-cmd=break]')
    ed.page.click('[data-choice=outline]')


def wait_current(ed, text):
    ed.page.wait_for_function(f"(text) => ({CURRENT}) === text", arg=text)


def long_doc(ed):
    ed.open()
    ed.js("""(() => {
      const lines = Array.from({ length: 6000 }, (_, i) => (i % 100 === 50 ? `Heading ${i}` : `words ${i}`));
      tpw.editor.load(lines.join('\\n'), 0);
      const leaves = tpw.view.index.rowsBetween(0, 6000);
      for (let i = 50; i < 6000; i += 100) tpw.editor.setBlockKind(leaves[i].start, leaves[i].start, 1, 0, 0);
      tpw.view.refresh();
      tpw.view.setCaret(leaves[0].start);
    })()""")


@test
def it_lists_the_headings_and_goes_to_them(ed):
    doc(ed, STORY)
    eq(ed.page.locator('.tpw-outline').count(), 0, 'closed at first')
    ed.js("tpw.ed.ui.outline.open()")
    eq(ed.js(ITEMS), [['First chapter', 1], ['A part of it', 2], ['Second chapter', 1]])
    eq(ed.js(CURRENT), None, 'above the first')
    ed.caret('two', 1)
    wait_current(ed, 'A part of it')
    ed.type('!')
    ed.caret('First', None)
    ed.type(' <i>')
    ed.page.wait_for_function(f"JSON.stringify({ITEMS}).includes('First chapter <i>')")
    wait_current(ed, 'First chapter <i>')
    ed.page.click('.tpw-outline [role=treeitem] >> nth=2')
    eq(chosen(ed), ['Second chapter', 0, 0])
    wait_current(ed, 'Second chapter')
    eq(ed.js("document.activeElement === tpw.view.root"), True)
    eq(ed.js("(() => { const a = document.querySelector('.tpw-outline').getBoundingClientRect(), b = document.querySelector('.tpw-page').getBoundingClientRect(); return a.right <= b.left; })()"), True, 'beside the page')
    ed.page.click('.tpw-outline-close')
    eq(ed.page.locator('.tpw-outline').is_visible(), False)


@test
def by_keyboard(ed):
    doc(ed, STORY)
    ed.caret('two', 1)
    button(ed)
    focused = "document.activeElement.textContent"
    eq(ed.js(focused), 'A part of it', 'at the heading the reader is in')
    ed.press('ArrowDown')
    eq(ed.js(focused), 'Second chapter')
    ed.press('ArrowDown')
    ed.press('Home')
    eq(ed.js(focused), 'First chapter')
    ed.press('Enter')
    eq(chosen(ed), ['First chapter', 0, 0])
    ed.type('x')
    eq('xFirst chapter' in ed.texts(), True)
    button(ed)
    eq(ed.page.locator('.tpw-outline').is_visible(), False, 'the menu closes it')


@test
def it_follows_the_reader_of_a_long_locked_document(ed):
    long_doc(ed)
    ed.js("tpw.view.setReadOnly(true)")
    button(ed)
    ed.page.wait_for_function(f"({ITEMS}).length === 60")
    eq(ed.js("[...document.querySelectorAll('[data-choice]')].filter((b) => !b.disabled).map((b) => b.dataset.choice)"), ['outline', 'versions'], 'the rest of the menu is off')
    ed.page.click('.tpw-outline [role=treeitem] >> nth=40')
    eq(chosen(ed), ['Heading 4050', 0, 0])
    wait_current(ed, 'Heading 4050')
    ed.js("document.querySelector('.tpw-scroller').scrollTop = 0")
    wait_current(ed, None)
    ed.js("(() => { const box = document.querySelector('.tpw-scroller'); box.scrollTop = box.scrollHeight / 6 })()")
    ed.page.wait_for_function(f"/^Heading (9|10)50$/.test({CURRENT})")
    # The panel stays where the text scrolls by, and shows the current one.
    eq(ed.js("""(() => {
      const box = document.querySelector('.tpw-scroller').getBoundingClientRect();
      const el = document.querySelector('.tpw-outline').getBoundingClientRect();
      return [Math.abs(el.top - box.top) < 2, el.bottom <= box.bottom + 1];
    })()"""), [True, True])


@test
def in_a_narrow_window_it_lies_over_the_page(ed):
    ed.page.set_viewport_size({'width': 600, 'height': 700})
    doc(ed, STORY)
    ed.js("tpw.ed.ui.outline.open({ focus: true })")
    ed.press('Escape')
    eq(ed.page.locator('.tpw-outline').is_visible(), False)
    eq(ed.js("document.activeElement === tpw.view.root"), True)
    ed.js("tpw.ed.ui.outline.open()")
    ed.page.click('.tpw-outline [role=treeitem] >> nth=1')
    eq(ed.page.locator('.tpw-outline').is_visible(), False, 'out of the way')
    eq(chosen(ed), ['A part of it', 0, 0])
    ed.js("document.documentElement.dir = 'rtl'; tpw.ed.ui.outline.open({ focus: true })")
    eq(ed.js("Math.round(document.querySelector('.tpw-outline').getBoundingClientRect().right) >= document.querySelector('.tpw-scroller').clientWidth - 20"), True, 'on the right')


@test
def a_document_without_headings_says_so(ed):
    doc(ed, ['a', 'b'])
    ed.js("tpw.ed.ui.outline.open()")
    eq(ed.page.inner_text('.tpw-outline-empty'), 'The document has no headings yet.')
    ed.caret('a', 0)
    ed.press('Mod+Alt+1')
    ed.page.wait_for_function(f"({ITEMS}).length === 1")
    eq(ed.page.locator('.tpw-outline-empty').is_visible(), False)


if __name__ == '__main__':
    run()
