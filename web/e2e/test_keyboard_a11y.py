"""What a mouse can do is done from the keyboard here, and what has the focus or
is on can be seen: in light and dark, and in forced colours."""
import base64

from firefox import Unsupported
from harness import FIREFOX, eq, run, test
from test_screen_reader import TABLE, embed, nodes, table_action
from test_theme import HELPERS

TB = '#format-toolbar'


def focused(ed, what):
    return ed.js(f'document.activeElement.matches({what!r})')


# --- menus -------------------------------------------------------------------


@test
def a_list_is_numbered_from_a_number_typed_into_the_menu(ed):
    embed(ed, '<p>top</p><ol><li>one</li><li>two</li></ol>')
    ed.caret('one')
    ed.press('Shift+F10')
    ed.press('End')
    ed.press('Enter')
    role = ed.js("document.querySelector('.tpw-table-menu').getAttribute('role')")
    ed.press('Mod+a')
    ed.type('7')
    ed.press('Tab')
    assert focused(ed, '.tpw-table-menu [type=submit]')
    ed.press('Shift+Tab')
    assert focused(ed, '.tpw-table-menu input')
    ed.press('Tab')
    ed.press('Enter')
    eq(ed.js("tpw.view.root.querySelector('li').value"), 7)
    eq(ed.js('tpw.view.hasFocus()'), True)
    eq(role, 'dialog', 'a form is no menu')
    ed.press('Shift+F10')
    eq(ed.js("document.querySelector('.tpw-table-menu').getAttribute('role')"), 'menu')


@test
def the_arrows_walk_past_a_select_and_leave_its_value(ed):
    ed.open('sample=formatting')
    ed.caret('Treapwriter DOM view', 3)
    kind = "tpw.view.root.querySelector('h1')?.textContent"
    was = ed.js(kind)
    assert was
    ed.page.focus(f'{TB} [data-cmd=style]')
    for to in ('font', 'size'):
        ed.press('ArrowRight')
        eq(ed.js('document.activeElement.dataset.cmd'), to)
    ed.press('ArrowLeft')
    eq(ed.js('document.activeElement.dataset.cmd'), 'font')
    eq(ed.js(kind), was, 'still a heading')


@test
def a_palette_gives_the_focus_back_to_its_button(ed):
    ed.open('sample=formatting')
    ed.caret('Treapwriter DOM view', 3)
    button = f'{TB} [data-cmd=highlight]'
    ed.page.focus(button)
    ed.press('Enter')
    assert focused(ed, '.tpw-tb-palette button')
    ed.press('Escape')
    assert focused(ed, button), 'Escape goes back to the button'
    eq(ed.page.get_attribute(button, 'aria-expanded'), 'false')
    ed.press('Enter')
    ed.press('Tab')
    eq(ed.page.get_attribute(button, 'aria-expanded'), 'false', 'Tab leaves and closes it')


@test
def a_palette_tells_which_colour_is_on(ed):
    ed.open('sample=formatting')
    ed.caret('Treapwriter DOM view', 0)
    r = ed.leaf('Treapwriter DOM view')
    ed.select(r['start'], r['start'] + 8)
    on = f"[...document.querySelectorAll('{TB} [data-cmd=highlight] + .tpw-tb-palette [aria-checked=true]')].map((b) => b.getAttribute('aria-label'))"
    ed.page.focus(f'{TB} [data-cmd=highlight]')
    ed.press('Enter')
    eq(ed.js(on), ['None'])
    ed.press('ArrowRight')
    first = ed.js("document.activeElement.getAttribute('aria-label')")
    assert first != 'None'
    ed.press('Enter')
    ed.page.focus(f'{TB} [data-cmd=highlight]')
    ed.press('Enter')
    eq(ed.js(on), [first])


@test(backends=['wasm'])
def a_column_is_made_wider_from_the_menu(ed):
    embed(ed, TABLE)
    widths = "[...tpw.view.root.querySelectorAll('tr:first-child td')].map((td) => Math.round(td.getBoundingClientRect().width))"
    was = ed.js(widths)
    ed.caret('Name')
    ed.press('Shift+F10')
    ed.press('Escape')
    # The table moves on, and what was worked out about it is from before.
    ed.caret('top')
    ed.type('more ')
    ed.caret('Name')
    table_action(ed, 'Make column wider')
    now = ed.js(widths)
    assert now[0] > was[0] + 10 and abs(sum(now) - sum(was)) <= 2, (was, now)
    # The last one has its border on the other side.
    ed.caret('30')
    table_action(ed, 'Make column wider')
    same = lambda a: all(abs(x - y) <= 1 for x, y in zip(ed.js(widths), a))
    assert same(was), 'back where it was'
    table_action(ed, 'Make column narrower')
    assert same(now)
    ed.press('Mod+z')
    assert same(was)
    eq(ed.js('tpw.view.hasFocus()'), True)


@test
def every_control_has_a_name(ed):
    ed.open('sample=formatting')
    r = ed.leaf('Treapwriter DOM view')
    ed.js('(a) => tpw.comments.addComment("why?", a, a + 5)', r['start'])
    ed.js("tpw.view.setMode('suggest')")
    ed.caret('Treapwriter DOM view', None)
    ed.type(' more')
    ed.js("tpw.view.setMode('edit')")
    ed.press('Mod+f')
    ed.page.wait_for_selector('.tpw-sug-card')
    kinds = {'button', 'checkbox', 'combobox', 'textbox', 'menu', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'toolbar', 'link', 'spinbutton', 'dialog', 'search', 'complementary'}
    found = [n for n in nodes(ed, 'document.body') if n[0] in kinds]
    assert len(found) > 40, len(found)
    eq([n[:2] for n in found if not n[1].strip()], [])


@test
def the_demo_pages_say_their_language(ed):
    for name in ('dom', 'dom-collab', 'canvas', 'collab', 'collab-ws', 'index'):
        html = ed.js("(u) => fetch(u).then((r) => r.text())", ed.page.url.split('/e2e')[0] + f'/{name}.html') if name != 'dom' else None
        if html is None:
            ed.open()
            eq(ed.js('document.documentElement.lang'), 'en')
        else:
            assert '<html lang="en">' in html, name


# --- what is seen ------------------------------------------------------------

THEMES = ('light', 'dark')


@test(backends=['wasm'])
def the_edge_of_a_field_can_be_seen(ed):
    for theme in THEMES:
        ed.page.emulate_media(color_scheme=theme)
        ed.open('sample=formatting')
        ed.js(HELPERS)
        r = ed.leaf('Treapwriter DOM view')
        ed.js('(a) => tpw.comments.addComment("why?", a, a + 5)', r['start'])
        ed.js('tpw.find.open({ replace: true })')
        ed.page.wait_for_selector('.tpw-cc-reply-input')
        low = ed.js("""[...document.querySelectorAll('input, select, textarea')].filter((e) => e.checkVisibility() && e.getClientRects().length).map((e) => {
          const out = theme.behind(e.parentElement);
          return [e.className || e.dataset.cmd || e.getAttribute('aria-label'), theme.ratio(theme.over(theme.rgba(getComputedStyle(e).borderTopColor), out), out)];
        })""")
        assert len(low) >= 6, low
        eq([x for x in low if x[1] < 3], [], theme)


@test(backends=['wasm'])
def a_button_that_is_on_can_be_told_from_one_that_is_off(ed):
    for theme in THEMES:
        ed.page.emulate_media(color_scheme=theme)
        ed.open('sample=formatting')
        ed.js(HELPERS)
        ed.caret('Treapwriter DOM view', 3)
        r = ed.js("""(() => {
          const e = document.querySelector('#format-toolbar [aria-pressed=true]');
          const out = theme.behind(e.parentElement);
          return theme.ratio(theme.over(theme.rgba(getComputedStyle(e).borderTopColor), out), out);
        })()""")
        assert r >= 3, (theme, r)


def outline(ed):
    return ed.js("""(() => {
      const s = getComputedStyle(document.activeElement);
      return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0;
    })()""")


@test
def the_focus_is_seen_wherever_the_keyboard_takes_it(ed):
    ed.open('sample=formatting')
    ed.js("tpw.view.setMode('suggest')")
    ed.caret('Treapwriter DOM view', 3)
    ed.type('x')
    ed.js("tpw.view.setMode('edit')")
    unseen = []

    def look():
        if not outline(ed):
            unseen.append(ed.js("document.activeElement.className || document.activeElement.textContent"))
    ed.press('Alt+F10')
    for _ in range(12):
        look()
        ed.press('ArrowRight')
    ed.page.focus('.tpw-sug-menu-btn')
    ed.press('Enter')
    look()
    ed.press('Escape')
    ed.press('Mod+f')
    for _ in range(4):
        ed.press('Tab')
        look()
    ed.press('Escape')
    eq(unseen, [])
    # A text that is locked has no caret to show where the keys go.
    ed.js("tpw.view.setReadOnly(true)")
    ed.page.focus('.tpw-mode-select')
    for _ in range(12):
        if ed.js("document.activeElement === tpw.view.root"):
            break
        ed.press('Tab')
    eq(ed.js("document.activeElement === tpw.view.root"), True)
    eq(outline(ed), True, 'the locked text')


def colour(ed, element, x=0.5, y=0.5):
    """The colour on screen at a place in `element`."""
    box = ed.page.locator(element).first.bounding_box()
    clip = {'x': box['x'] + box['width'] * x, 'y': box['y'] + box['height'] * y, 'width': 1, 'height': 1}
    png = base64.b64encode(ed.page.screenshot(clip=clip)).decode()
    return ed.js("""async (src) => {
      const img = new Image();
      img.src = 'data:image/png;base64,' + src;
      await img.decode();
      const c = document.createElement('canvas').getContext('2d');
      c.drawImage(img, 0, 0);
      return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3).join();
    }""", png)


def forced(ed):
    if FIREFOX:
        raise Unsupported('BiDi has no forced colours')
    ed.page.emulate_media(forced_colors='active')


@test(backends=['wasm'])
def forced_colours_leave_what_colour_tells(ed):
    forced(ed)
    ed.open('sample=formatting')
    ed.caret('Treapwriter DOM view', 3)
    look = lambda sel: colour(ed, sel, 0.12, 0.2)
    ed.press('Mod+b') if ed.js("!document.querySelector('#format-toolbar [data-cmd=bold][aria-pressed=true]')") else None
    assert look(f'{TB} [data-cmd=bold]') != look(f'{TB} [data-cmd=strike]'), 'a button that is on'
    # A swatch is nothing but its colour.
    ed.page.focus(f'{TB} [data-cmd=highlight]')
    ed.press('Enter')
    swatches = ed.page.locator('.tpw-tb-palette:not([hidden]) .tpw-swatch:not(.tpw-swatch-none)').count()
    seen = {colour(ed, f'.tpw-tb-palette:not([hidden]) .tpw-swatch:not(.tpw-swatch-none) >> nth={i}') for i in range(swatches)}
    assert len(seen) > swatches / 2, seen
    ed.press('Escape')
    # Whether a task is ticked.
    box = '#editor li[data-kind="14"][data-checked="{}"]'
    ed.page.locator(box.format('true')).first.scroll_into_view_if_needed()
    tick = ed.js("""(() => { const s = (v) => getComputedStyle(document.querySelector(`#editor li[data-kind="14"][data-checked="${v}"]`), '::before');
      return s('true').forcedColorAdjust; })()""")
    eq(tick, 'none')


@test(backends=['wasm'])
def forced_colours_show_selected_cells_and_matches(ed):
    forced(ed)
    embed(ed, TABLE)
    ed.caret('Ann', None)
    ed.press('Shift+ArrowRight')
    cells = "tpw.view.root.querySelectorAll('.tpw-cell-selected').length"
    eq(ed.js(cells), 2)
    assert colour(ed, '.tpw-cell-selected', 0.8, 0.5) != colour(ed, 'td', 0.8, 0.5)
    ed.press('Escape')
    ed.press('Mod+f')
    ed.type('after')
    ed.page.wait_for_function('tpw.ui.find.index === 0')
    ed.page.wait_for_timeout(200)
    r = ed.js("""(() => { const r = tpw.view.highlights.rangeOf(tpw.ui.find.res.starts[0], tpw.ui.find.res.ends[0]).getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()""")
    shot = lambda x, y: ed.page.screenshot(clip={'x': x, 'y': y, 'width': 1, 'height': 1})
    assert shot(r[0] + 1, r[1] + 1) != shot(r[0] + r[2] + 30, r[1] + 1), 'the match'


@test(backends=['wasm'])
def nothing_moves_by_itself_when_less_motion_is_asked_for(ed):
    if FIREFOX:
        raise Unsupported('BiDi has no reduced motion')
    ed.page.emulate_media(reduced_motion='reduce')
    ed.open('sample=formatting')
    ed.js("""(() => {
      const el = document.createElement('span');
      el.className = 'tpw-image-missing';
      el.dataset.tpwText = '![x](tpw-upload:1)';
      el.id = 'turns';
      document.querySelector('.tpw-page').append(el);
      tpw.view.root.parentElement.classList.add('x');
      const dom = document.createElement('div');
      dom.className = 'tpw-dom';
      dom.append(el);
      document.body.append(dom);
    })()""")
    eq(ed.js("getComputedStyle(document.getElementById('turns'), '::before').animationName"), 'none')


# --- out of the text ---------------------------------------------------------


def between_two_buttons(ed, doc, options=''):
    embed(ed, doc, options)
    ed.js("""(() => {
      const host = document.getElementById('host');
      for (const [id, where] of [['before', 'beforebegin'], ['after', 'afterend']]) {
        host.insertAdjacentHTML(where, `<button id="${id}">${id}</button>`);
      }
    })()""")


LISTS = '<p>one</p><ul><li>two</li><li>three</li></ul>' + TABLE + '<p>last</p>'


@test
def escape_and_then_tab_leave_the_text(ed):
    between_two_buttons(ed, LISTS)
    was = ed.texts()
    # In a table its own bar comes first.
    for at, to in (('one', '#after'), ('three', '#after'), ('Name', '[data-action=row-above]'), ('last', '#after')):
        ed.caret(at)
        ed.press('Escape')
        ed.press('Tab')
        assert focused(ed, to), f'forwards from {at}'
    ed.press('Shift+Tab')
    assert ed.js('tpw.view.hasFocus()'), 'and back'
    # The toolbar lies between the text and the button before it.
    for at in ('one', 'three', 'Age'):
        ed.caret(at)
        ed.press('Escape')
        ed.press('Shift+Tab')
        assert ed.js("!tpw.view.hasFocus() && document.activeElement !== document.body && !document.activeElement.matches('#after')"), f'backwards from {at}'
    eq(ed.texts(), was, 'no key changed the text')


@test
def without_escape_right_before_it_tab_is_the_editors(ed):
    between_two_buttons(ed, LISTS)

    def tab_types(why):
        n = ed.texts()[0].count('\t')
        ed.press('Tab')
        assert ed.js('tpw.view.hasFocus()'), why
        eq(ed.texts()[0].count('\t'), n + 1, why)

    ed.caret('one')
    tab_types('Tab alone')
    ed.press('Escape')
    ed.press('ArrowRight')
    tab_types('another key between')
    ed.press('Escape')
    ed.page.locator('.tpw-dom > *').first.click()
    tab_types('a click between')
    ed.press('Escape')
    ed.press('Tab')
    assert focused(ed, '#after')
    ed.press('Shift+Tab')
    tab_types('only once')

    ed.caret('three')
    ed.press('Escape')
    ed.press('End')
    ed.press('Tab')
    eq(ed.js("tpw.view.root.querySelectorAll('ul ul li').length"), 1, 'a list item goes in')
    ed.caret('Name')
    ed.press('Escape')
    ed.press('Home')
    ed.press('Tab')
    eq(ed.sel(), {'anchor': ed.leaf('Age')['start'], 'head': ed.leaf('Age')['start'] + 3}, 'and a table goes on to the next cell')


@test
def escape_still_does_what_it_did(ed):
    between_two_buttons(ed, LISTS)
    ed.caret('Name')
    ed.press('Shift+ArrowDown')
    assert ed.js('Boolean(tpw.view.cells.state())')
    ed.press('Escape')
    assert not ed.js('Boolean(tpw.view.cells.state())'), 'the cells are let go'
    ed.press('Tab')
    assert focused(ed, '[data-action=row-above]')

    ed.caret('one')
    ed.press('Mod+f')
    ed.type('two')
    ed.press('Escape')
    assert ed.js("document.querySelector('.tpw-find').hidden && tpw.view.hasFocus()")
    ed.press('Tab')
    assert ed.js('tpw.view.hasFocus()'), 'that Escape was the bar\'s'

    # An input method's own Escape says nothing about leaving.
    ed.caret('last')
    ed.js("""tpw.view.root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true, composed: true }))""")
    ed.press('Tab')
    assert ed.js('tpw.view.hasFocus()'), 'the composition was meant'


@test
def a_key_of_the_hosts_does_not_keep_anyone_in(ed):
    between_two_buttons(ed, '<p>one</p>', "keymap: { Tab: () => true, 'Shift-Tab': () => true }")
    ed.caret('one')
    ed.press('Tab')
    assert ed.js('tpw.view.hasFocus()')
    ed.press('Escape')
    ed.press('Tab')
    assert focused(ed, '#after')


@test
def the_way_out_is_told_while_the_text_can_be_edited(ed):
    embed(ed, '<p>one</p>')
    told = "tpw.view.root.getAttribute('aria-description')"
    assert 'Escape' in ed.js(told) and 'Tab' in ed.js(told)
    ed.js('tpw.view.setReadOnly(true)')
    eq(ed.js(told), None, 'Tab alone leaves it')
    ed.js('tpw.view.setReadOnly(false)')
    assert ed.js(told)
    ed.js('window.root = tpw.view.root; tpw.view.destroy()')
    eq(ed.js("root.getAttribute('aria-description')"), None)


if __name__ == '__main__':
    run()
