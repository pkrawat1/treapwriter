"""Alt+F10 from the text to the bar over a table, a picture or a link, on to
the toolbar, and Escape back to where the writer was."""
from harness import test, eq, run
from test_images import image, load


def at(ed):
    """The bar the focus is in, 'text' for the text itself."""
    return ed.js("""(() => {
      const el = document.activeElement;
      if (el.id === 'editor') return 'text';
      const bars = { '.tpw-table-toolbar': 'table', '.tpw-image-tools': 'picture', '.tpw-link-chip': 'link', '#format-toolbar': 'toolbar' };
      return Object.entries(bars).find(([css]) => el.closest(css))?.[1] ?? el.tagName;
    })()""")


def there_and_back(ed, bars):
    """Walks `bars` with Alt+F10 and leaves each with Escape."""
    sel, cells = ed.sel(), ed.js('tpw.view.cells.active')
    top = ed.js("document.getElementById('scroller').scrollTop")
    for n in range(1, len(bars) + 2):
        for _ in range(n):
            ed.press('Alt+F10')
        eq(at(ed), bars[(n - 1) % len(bars)], f'after {n} presses')
        ed.press('Escape')
        ed.page.wait_for_timeout(30)
        eq(at(ed), 'text')
        eq((ed.sel(), ed.js('tpw.view.cells.active')), (sel, cells), f'Escape after {n} presses')
        if not cells:
            eq(ed.dom_sel(), sel)
    eq(ed.js("document.getElementById('scroller').scrollTop"), top, 'the page stays')


def table(ed):
    load(ed, 'one', 'two')
    ed.caret('one', None)
    ed.js('tpw.view.insertTable(3, 3)')
    ed.type('cell')


@test
def the_table_bar_comes_before_the_toolbar_in_a_table(ed):
    table(ed)
    there_and_back(ed, ['table', 'toolbar'])
    ed.type('s')
    assert 'cells' in ed.texts(), ed.texts()
    # Out of the table there is only the toolbar.
    ed.caret('two', 1)
    there_and_back(ed, ['toolbar'])


@test
def selected_cells_stay_selected_while_the_bar_is_used(ed):
    table(ed)
    box = [ed.page.locator('#editor td, #editor th').nth(i).bounding_box() for i in (0, 4)]
    ed.page.mouse.move(box[0]['x'] + 20, box[0]['y'] + 10)
    ed.page.mouse.down()
    ed.page.mouse.move(box[1]['x'] + 20, box[1]['y'] + 10, steps=5)
    ed.page.mouse.up()
    ed.page.wait_for_timeout(50)
    assert ed.js('tpw.view.cells.active')
    there_and_back(ed, ['table', 'toolbar'])
    if ed.backend == 'mock':
        return  # it cannot merge
    # Merge is there for a selection of cells only.
    ed.press('Alt+F10')
    for _ in range(20):
        if ed.js("document.activeElement.dataset.action") == 'merge':
            break
        ed.press('ArrowRight')
    ed.press('Enter')
    eq(at(ed), 'text')
    eq(ed.js("[...document.querySelectorAll('#editor :is(td, th)')].filter((c) => c.colSpan === 2 && c.rowSpan === 2).length"), 1)


@test
def a_picture_and_a_link_have_their_bar_first(ed):
    load(ed, 'one', image('pic', width=200), 'two words')
    r = ed.leaf('![pic]')
    ed.select(r['start'], r['start'] + r['len'])
    there_and_back(ed, ['picture', 'toolbar'])
    s = ed.leaf('two words')['start']
    ed.select(s, s + 3)
    ed.press('Mod+k')
    ed.type('example.test')
    ed.press('Enter')
    ed.select(s + 1, s + 1)
    ed.page.wait_for_timeout(50)
    there_and_back(ed, ['link', 'toolbar'])
    # The buttons of the chip, from the keyboard.
    ed.press('Alt+F10')
    ed.press('ArrowLeft')
    eq(ed.js('document.activeElement.className'), 'tpw-link-remove')
    ed.press('Enter')
    eq((at(ed), ed.js("document.querySelectorAll('#editor a').length")), ('text', 0))


@test
def a_link_in_a_table_leads_to_every_bar_in_turn(ed):
    table(ed)
    s = ed.leaf('cell')['start']
    ed.select(s, s + 4)
    ed.press('Mod+k')
    ed.type('example.test')
    ed.press('Enter')
    ed.select(s + 1, s + 1)
    ed.page.wait_for_timeout(50)
    there_and_back(ed, ['link', 'table', 'toolbar'])


@test
def a_read_only_view_has_the_link_and_the_outline_to_go_to(ed):
    table(ed)
    s = ed.leaf('cell')['start']
    ed.select(s, s + 4)
    ed.press('Mod+k')
    ed.type('example.test')
    ed.press('Enter')
    ed.js('tpw.view.setReadOnly(true)')
    ed.select(s + 1, s + 1)
    ed.page.wait_for_timeout(50)
    there_and_back(ed, ['link', 'toolbar'])
    ed.caret('two', 1)
    there_and_back(ed, ['toolbar'])


if __name__ == '__main__':
    run()
