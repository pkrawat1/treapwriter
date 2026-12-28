"""The editor with everything on, in a shadow root as a web component keeps it.
The document hears of nothing in there: its active element, the target of its
events and the element at a point are all the component itself. Each test runs
in an open and in a closed root, where the path of an event is no help either."""
import json

from firefox import Unsupported
from harness import BASE, FIREFOX, eq, run, test
from test_images import drag

DOC = '<p>Hello brave world</p><p>second line</p>'
PIC = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='


def shadow(ed, mode, doc=DOC, options=''):
    ed.page.goto(f'{BASE}/e2e/embed.html')
    ed.page.wait_for_function('window.treapwriter')
    ed.js(f"""(async () => {{
      window.tpw?.destroy();
      document.getElementById('host').replaceChildren();
      const shell = document.createElement('div');
      shell.style.height = '100%';
      document.getElementById('host').append(shell);
      window.tree = shell.attachShadow({{ mode: '{mode}' }});
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = '../treapwriter.css';
      const box = document.createElement('div');
      box.style.height = '100%';
      const ready = new Promise((r) => (css.onload = r));
      tree.append(css, box);
      await ready;
      window.tpw = await treapwriter.createEditor({{ parent: box, backend: '{ed.backend}', comments: {{ user: {{ id: 'a', name: 'Alice' }} }}, suggestions: true, doc: {json.dumps(doc)}, {options} }});
      window.$ = (s) => tree.querySelector(s);
      window.seen = (s) => {{ const el = $(s); return Boolean(el && el.checkVisibility() && el.getClientRects().length); }};
      window.focused = () => tree.activeElement;
    }})()""")


def both(fn):
    def in_each(ed):
        for mode in ('open', 'closed'):
            try:
                fn(ed, mode)
            except Exception as e:
                raise AssertionError(f'in a {mode} shadow root: {e}') from e
    in_each.__name__ = fn.__name__
    in_each.__module__ = fn.__module__
    return test(in_each)


def middle(ed, find):
    b = ed.js(f"""(() => {{
      const b = ({find}).getBoundingClientRect();
      return [b.left + b.width / 2, b.top + b.height / 2, b.width];
    }})()""")
    assert b[2], f'{find} does not show'
    return b[0], b[1]


def click(ed, css, **how):
    ed.page.mouse.click(*middle(ed, f'$({json.dumps(css)})'), **how)


def on_text(ed, leaf, off):
    """The point in front of unit `off` of the text of a leaf."""
    return ed.js(f"""(() => {{
      const row = tpw.view.leaves[{leaf}];
      const b = tpw.view._caretRect(row, row.start + {off});
      return [b.left + 1, (b.top + b.bottom) / 2];
    }})()""")


def select(ed, leaf, a, b):
    ed.js(f'(() => {{ const {{ start }} = tpw.view.leaves[{leaf}]; tpw.focus(); tpw.view.setSelection(start + {a}, start + {b}); }})()')


def leaf(ed, n):
    return ed.js(f'tpw.view.leaves[{n}].text')


def the_mouse_and_the_keys_select_text(ed, mode, safari=False):
    shadow(ed, mode)
    if safari:
        # It has no getSelection on a shadow root, and tells by another name.
        ed.js('void delete ShadowRoot.prototype.getSelection')
    # What the browser selected is what a command acts on.
    ed.page.mouse.click(*on_text(ed, 1, 2))
    eq(ed.js('tpw.view.getSelection().head - tpw.view.leaves[1].start'), 2)
    ed.press('Shift+ArrowRight')
    ed.press('Shift+ArrowRight')
    eq(ed.js('(({ anchor, head }) => [anchor, head].map((p) => p - tpw.view.leaves[1].start))(tpw.view.getSelection())'), [2, 4])
    ed.press('ArrowRight')
    ed.press('Shift+ArrowLeft')
    eq(ed.js('(({ anchor, head }) => [anchor, head].map((p) => p - tpw.view.leaves[1].start))(tpw.view.getSelection())'), [4, 3])
    ed.page.mouse.click(*on_text(ed, 0, 5))
    ed.type('!')
    eq(leaf(ed, 0), 'Hello! brave world')
    ed.page.mouse.move(*on_text(ed, 1, 0))
    ed.page.mouse.down()
    ed.page.mouse.move(*on_text(ed, 1, 3), steps=3)
    ed.page.mouse.move(*on_text(ed, 1, 6), steps=3)
    ed.page.mouse.up()
    ed.type('X')
    eq(leaf(ed, 1), 'X line')
    for _ in range(3):
        ed.press('Shift+ArrowRight')
    ed.type('Y')
    eq(leaf(ed, 1), 'XYne')


both(the_mouse_and_the_keys_select_text)


@test
def the_selection_is_read_the_way_safari_tells_it(ed):
    if not ed.js("typeof ShadowRoot.prototype.getSelection === 'function'"):
        raise Unsupported('its document already names the place in the shadow root')
    the_mouse_and_the_keys_select_text(ed, 'open', safari=True)


@both
def the_toolbar_acts_on_the_text_and_gives_the_keyboard_back(ed, mode):
    shadow(ed, mode)
    select(ed, 0, 0, 5)
    click(ed, '[data-cmd="bold"]')
    eq(ed.js('tpw.view.hasFocus()'), True)
    assert '<strong>Hello' in ed.js('tpw.getHTML()') or '<b>Hello' in ed.js('tpw.getHTML()'), ed.js('tpw.getHTML()')
    # A palette stays open until a colour in it is pressed.
    click(ed, '[data-cmd="color"]')
    eq(ed.js("seen('[data-cmd=\"color\"] + .tpw-tb-palette')"), True)
    x, y = middle(ed, "$('[data-cmd=\"color\"] + .tpw-tb-palette [data-value=\"#cc0000\"]')")
    ed.page.mouse.move(x, y)
    ed.page.mouse.down()
    eq(ed.js("seen('[data-cmd=\"color\"] + .tpw-tb-palette')"), True, 'the press on a colour closed the palette under it')
    ed.page.mouse.up()
    assert 'cc0000' in ed.js('tpw.getHTML()') or '204, 0, 0' in ed.js('tpw.getHTML()'), ed.js('tpw.getHTML()')
    eq(ed.js('tpw.view.hasFocus()'), True)
    # From the keyboard: Alt+F10 to the row, an arrow to the next control.
    ed.press('Alt+F10')
    eq(ed.js("Boolean(focused()?.closest('.tpw-fmt-toolbar'))"), True)
    ed.js("$('[data-cmd=\"bold\"]').focus()")
    ed.press('ArrowRight')
    eq(ed.js('focused().dataset.cmd'), 'italic')
    ed.press('Enter')
    eq(ed.js('tpw.view.hasFocus()'), True)
    ed.type('Oh')
    eq(leaf(ed, 0), 'Oh brave world')


@both
def the_style_list_keeps_what_is_being_chosen_in_it(ed, mode):
    """The list shows the block at the caret, except while it is open."""
    shadow(ed, mode)
    select(ed, 0, 0, 0)
    ed.js("(() => { const s = $('[data-cmd=\"style\"]'); s.focus(); s.value = '2'; tpw.ui.toolbar.update(); })()")
    eq(ed.js("$('[data-cmd=\"style\"]').value"), '2')
    ed.js("$('[data-cmd=\"style\"]').dispatchEvent(new Event('change', { bubbles: true }))")
    assert '<h2>Hello' in ed.js('tpw.getHTML()'), ed.js('tpw.getHTML()')
    eq(ed.js('tpw.view.hasFocus()'), True)


@both
def the_menu_of_a_narrow_toolbar_can_be_used(ed, mode):
    shadow(ed, mode)
    ed.page.set_viewport_size({'width': 420, 'height': 800})
    ed.page.wait_for_function("!$('[data-cmd=\"more\"]').closest('[hidden]') && seen('[data-cmd=\"more\"]')")
    # The controls go into the menu in the frames after.
    ed.page.wait_for_timeout(200)
    select(ed, 0, 0, 5)
    click(ed, '[data-cmd="more"]')
    name = ed.js("""(() => {
      const more = tpw.ui.toolbar.more.menu;
      return [...more.querySelectorAll('button[data-cmd]')].find((b) => ['strike', 'code', 'bullet', 'underline', 'italic'].includes(b.dataset.cmd)).dataset.cmd;
    })()""")
    before = ed.js('tpw.getHTML()')
    x, y = middle(ed, f"$('[data-cmd=\"{name}\"]')")
    ed.page.mouse.move(x, y)
    ed.page.mouse.down()
    eq(ed.js(f"seen('[data-cmd=\"{name}\"]')"), True, 'the press closed the menu under it')
    ed.page.mouse.up()
    assert ed.js('tpw.getHTML()') != before, name
    ed.page.set_viewport_size({'width': 1200, 'height': 900})


@both
def the_link_form_opens_from_the_toolbar_and_its_chip_follows_the_caret(ed, mode):
    shadow(ed, mode)
    select(ed, 0, 6, 11)
    click(ed, '[data-cmd="link"]')
    eq(ed.js("focused()?.className"), 'tpw-link-url', 'the form keeps the keyboard')
    ed.type('example.com')
    ed.press('Enter')
    assert 'example.com' in ed.js('tpw.getHTML()'), ed.js('tpw.getHTML()')
    ed.page.mouse.click(*on_text(ed, 0, 8))
    ed.page.wait_for_function("seen('.tpw-link-chip')", timeout=3000)
    # Work in the find bar is not covered by the chip.
    ed.press('Mod+f')
    eq(ed.js("focused()?.className"), 'tpw-find-input')
    ed.js('tpw.ui.linkUi.update()')
    eq(ed.js("seen('.tpw-link-chip')"), False)
    ed.press('Escape')
    select(ed, 0, 9, 9)
    click(ed, '.tpw-link-remove')
    assert 'example.com' not in ed.js('tpw.getHTML()'), ed.js('tpw.getHTML()')


@both
def an_image_is_added_and_described(ed, mode):
    shadow(ed, mode)
    select(ed, 0, 17, 17)
    ed.js("$('[data-cmd=\"image\"]').click()")
    eq(ed.js("focused()?.className"), 'tpw-image-url')
    ed.js(f'focused().value = {json.dumps(PIC)}')
    ed.press('Enter')
    ed.page.wait_for_function("$('img[data-tpw-atom], [data-tpw-atom] img')?.complete")
    at = ed.js("tpw.view.leaves.findIndex((r) => r.atom?.type === 'image')")
    ed.js(f'(() => {{ const r = tpw.view.leaves[{at}]; tpw.focus(); tpw.view.setSelection(r.start, r.start + r.len); }})()')
    eq(ed.js("seen('.tpw-image-tools')"), True)
    ed.press('Alt+F10')
    eq(ed.js("focused()?.className"), 'tpw-image-alt')
    ed.type('A sta')
    # What a peer does meanwhile does not take the words back out of the field.
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(tpw.view.leaves[0].start, tpw.view.leaves[0].start, 'AB', 2, 0, -1))")
    eq(ed.js("$('.tpw-image-alt').value"), 'A sta')
    ed.type('r')
    ed.press('Enter')
    eq(ed.js(f'tpw.view.leaves[{at}].atom.alt'), 'A star')
    # Left for another field, the words are kept and so is the field.
    ed.press('Alt+F10')
    ed.type('A sun')
    ed.press('Mod+f')
    ed.page.wait_for_function(f"tpw.view.leaves[{at}].atom.alt === 'A sun'")
    eq(ed.js("focused()?.className"), 'tpw-find-input')


@both
def find_and_replace_keep_to_the_bar(ed, mode):
    shadow(ed, mode, '<p>one two one</p><p>one</p>')
    select(ed, 0, 0, 0)
    ed.press('Mod+h')
    eq(ed.js("[getComputedStyle($('.tpw-find')).position, focused()?.className]"), ['fixed', 'tpw-find-input'])
    ed.type('one')
    ed.page.wait_for_function("tpw.ui.find.res?.starts.length === 3")
    ed.js("$('.tpw-find-replace').focus()")
    ed.type('six')
    ed.press('Enter')
    eq(ed.js("focused()?.className"), 'tpw-find-replace', 'after one is replaced')
    ed.page.wait_for_function("tpw.view.leaves[0].text === 'six two one'")
    click(ed, '.tpw-find-replace-all')
    eq([leaf(ed, 0), leaf(ed, 1)], ['six two six', 'six'])
    ed.press('Escape')
    eq(ed.js("[seen('.tpw-find'), tpw.view.hasFocus()]"), [False, True])


@both
def a_comment_is_written_answered_and_left(ed, mode):
    shadow(ed, mode)
    select(ed, 0, 0, 5)
    ed.js('tpw.ui.comments.beginComment()')
    eq(ed.js("focused()?.className"), 'tpw-cc-new')
    ed.type('Why?')
    click(ed, '.tpw-cc-submit')
    ed.page.wait_for_function("$('.tpw-comment-card[data-thread]')")
    # A card that changes under the keyboard keeps it.
    ed.js("$('.tpw-cc-resolve').focus()")
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(tpw.view.leaves[0].start + 2, tpw.view.leaves[0].start + 2, 'AB', 2, 0, -1))")
    ed.page.wait_for_function("$('.tpw-cc-quote')?.textContent.includes('AB')")
    eq(ed.js("Boolean(focused()?.closest('.tpw-comment-card'))"), True)
    # Escape goes back to the text.
    ed.press('Escape')
    eq(ed.js('tpw.view.hasFocus()'), True)


@both
def the_table_menu_and_the_borders_work(ed, mode):
    shadow(ed, mode, '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table><p>x</p>')
    rows = "tree.querySelectorAll('.tpw-page tr').length"
    ed.page.mouse.click(*middle(ed, "$('td')"), button='right')
    eq(ed.js("seen('.tpw-table-menu')"), True)
    # It looks like a menu, so it lies where the editor's styles reach.
    eq(ed.js("getComputedStyle($('.tpw-table-menu')).position"), 'fixed')
    ed.press('ArrowDown')
    first = ed.js('focused()?.textContent')
    ed.press('ArrowDown')
    assert first and ed.js('focused()?.textContent') != first, 'the arrows walk the menu'
    n = ed.js(rows)
    x, y = middle(ed, "[...$('.tpw-table-menu').children].find((b) => /row below/i.test(b.textContent))")
    ed.page.mouse.move(x, y)
    ed.page.mouse.down()
    eq(ed.js("seen('.tpw-table-menu')"), True, 'the press closed the menu under it')
    ed.page.mouse.up()
    eq(ed.js(rows), n + 1)
    # A border is dragged.
    b = ed.js("(() => { const b = $('td').getBoundingClientRect(); return [b.right, b.top + 5, b.width]; })()")
    ed.page.mouse.move(b[0] - 1, b[1])
    ed.page.mouse.move(b[0], b[1])
    ed.page.mouse.down()
    ed.page.mouse.move(b[0] - 60, b[1], steps=4)
    ed.page.mouse.up()
    now = ed.js("$('td').getBoundingClientRect().width")
    assert abs(b[2] - 60 - now) < 8, f'{b[2]} to {now}'
    # Cells are selected with the mouse.
    ed.page.mouse.move(*middle(ed, "$('td')"))
    ed.page.mouse.down()
    ed.page.mouse.move(*middle(ed, "tree.querySelectorAll('td')[3]"), steps=6)
    ed.page.mouse.up()
    eq(ed.js('tpw.view.cells.active'), True)


@both
def a_suggestion_is_judged_from_its_card(ed, mode):
    shadow(ed, mode, options="mode: 'suggest'")
    select(ed, 0, 5, 5)
    ed.type('!!')
    ed.page.wait_for_function("$('.tpw-sug-card')")
    ed.js("$('.tpw-sug-reject').focus()")
    # A peer types in the middle of it: the card is built anew under the keyboard.
    ed.js("tpw.view.applyUntracked((e) => { const at = tpw.view.leaves[0].start + 6; e.applyEdit(at, at, 'AB', 2, 0, -1); })")
    ed.page.wait_for_function("$('.tpw-sug-what').textContent.includes('!AB!')")
    eq(ed.js("focused()?.className"), 'tpw-sug-reject')
    ed.js("$('.tpw-sug-accept').focus()")
    ed.press('Enter')
    eq(ed.js("Boolean($('.tpw-sug-card'))"), False)
    ed.page.mouse.click(*on_text(ed, 1, 2))
    ed.type('?')
    ed.page.wait_for_function("$('.tpw-sug-card')")
    # The menu over all suggestions.
    click(ed, '.tpw-sug-menu-btn')
    menu = "[...tree.querySelectorAll('[role=menu]')].find((m) => /all/i.test(m.textContent) && !m.hidden)"
    eq(ed.js(f"getComputedStyle({menu}).position"), 'fixed')
    first = ed.js('focused()?.textContent')
    ed.press('ArrowDown')
    assert first and ed.js('focused()?.textContent') != first, 'the arrows walk the menu'
    x, y = middle(ed, f"[...({menu}).querySelectorAll('button')].find((b) => /accept all/i.test(b.textContent))")
    ed.page.mouse.move(x, y)
    ed.page.mouse.down()
    assert ed.js(f'Boolean({menu})'), 'the press closed the menu under it'
    ed.page.mouse.up()
    eq(ed.js("Boolean($('.tpw-sug-card'))"), False)


@both
def a_selection_is_dragged_to_another_place(ed, mode):
    if FIREFOX and mode == 'closed':
        return  # its drags are made up by firefox.py, which cannot look in there
    shadow(ed, mode)
    select(ed, 0, 0, 6)
    drag(ed, on_text(ed, 0, 2), on_text(ed, 0, 12))
    ed.page.wait_for_function("tpw.view.leaves[0].text === 'brave Hello world'", timeout=3000)


@both
def a_long_text_is_drawn_as_it_scrolls_and_what_hangs_on_it_follows(ed, mode):
    """The scrolling of an element is heard inside its own shadow root only."""
    long = ''.join(f'<p>line {n} <a href="https://example.com/{n}">link</a></p>' for n in range(3000))
    shadow(ed, mode, long)
    for top in (20000, 40000):
        ed.js(f'void (tpw.ui.scroller.scrollTop = {top})')
        ed.page.wait_for_function("""(() => {
          const pane = tpw.ui.scroller.getBoundingClientRect();
          return tpw.view.rows.some((r) => {
            const b = r.leaf && r.el.getBoundingClientRect();
            return b && b.top > pane.top + 50 && b.bottom < pane.bottom - 50;
          });
        })()""", timeout=3000)
    # The chip of a link goes with it.
    ed.js("""(() => {
      const pane = tpw.ui.scroller.getBoundingClientRect();
      const r = tpw.view.leaves.find((r) => r.el.getBoundingClientRect().top > pane.top + pane.height / 2);
      tpw.focus();
      tpw.view.setSelection(r.start + r.len - 2);
    })()""")
    ed.page.wait_for_function("seen('.tpw-link-chip')")
    gap = """(() => {
      const chip = $('.tpw-link-chip').getBoundingClientRect();
      const line = tpw.view._leafRowAt(tpw.view.getSelection().head).el.getBoundingClientRect();
      return Math.max(chip.top - line.bottom, line.top - chip.bottom);
    })()"""
    assert ed.js(gap) < 20, ed.js(gap)
    ed.js('void (tpw.ui.scroller.scrollTop += 60)')
    ed.page.wait_for_timeout(150)
    assert ed.js(gap) < 20, 'the chip stayed behind when the text was scrolled'


@both
def an_editor_made_before_it_is_in_the_component_follows_what_scrolls_there(ed, mode):
    """A framework builds an element first and puts it in the page after."""
    shadow(ed, mode)
    long = ''.join(f'<p>line {n} <a href="https://example.com/{n}">link</a></p>' for n in range(3000))
    ed.js(f"""(async () => {{
      const old = tpw.ui.box.parentNode;
      tpw.destroy();
      const made = document.createElement('div');
      window.tpw = await treapwriter.createEditor({{ parent: made, backend: '{ed.backend}', doc: {json.dumps(long)} }});
      made.style.height = tpw.ui.box.style.height = 'auto';
      tpw.ui.scroller.style.cssText = 'overflow: visible; height: auto; flex: none';
      window.pane = document.createElement('section');
      pane.style.cssText = 'height: 400px; overflow: auto';
      pane.append(made);
      old.replaceWith(pane);
    }})()""")
    ed.page.wait_for_function('pane.scrollHeight > 20000')
    for top in (20000, 40000):
        ed.js(f'void (pane.scrollTop = {top})')
        ed.page.wait_for_function("""(() => {
          const box = pane.getBoundingClientRect();
          return tpw.view.rows.some((r) => {
            const b = r.leaf && r.el.getBoundingClientRect();
            return b && b.top > box.top + 50 && b.bottom < box.bottom - 50;
          });
        })()""", timeout=3000)


@both
def the_page_around_the_component_scrolls_to_the_caret(ed, mode):
    shadow(ed, mode, ''.join(f'<p>line {n}</p>' for n in range(60)))
    ed.js("""(() => {
      const host = document.getElementById('host');
      host.style.cssText = 'height: 300px; overflow: auto';
      host.firstChild.style.height = '';
      tpw.ui.box.style.height = 'auto';
      tpw.ui.box.parentNode.style.height = 'auto';
      tpw.ui.scroller.style.cssText = 'overflow: visible; height: auto; flex: none';
    })()""")
    assert ed.js("(() => { const h = document.getElementById('host'); return h.scrollHeight > h.clientHeight + 200; })()")
    select(ed, 0, 0, 0)
    ed.press('Mod+End' if ed.js("!/Mac/.test(navigator.platform)") else 'Meta+ArrowDown')
    ed.type('!')
    eq(ed.js('tpw.view.leaves.at(-1).text'), 'line 59!')
    shown = ed.js("""(() => {
      const b = tpw.view.leaves.at(-1).el.getBoundingClientRect();
      const h = document.getElementById('host').getBoundingClientRect();
      return [b.bottom - h.bottom, h.top - b.top];
    })()""")
    assert max(shown) < 1, f'the caret is out of sight: {shown}'


@both
def the_file_menu_says_what_went_wrong(ed, mode):
    shadow(ed, mode)
    ed.js("""(() => {
      const file = document.createElement('button');
      file.id = 'file';
      file.textContent = 'File';
      const input = document.createElement('input');
      input.type = 'file';
      input.hidden = true;
      tpw.ui.box.prepend(file, input);
      window.files = treapwriter.attachExport(() => tpw.view, file, input);
    })()""")
    click(ed, '#file')
    eq(ed.js("focused()?.getAttribute('role')"), 'menuitem')
    ed.press('Escape')
    ed.js("files.notify('No such file')")
    eq(ed.js("getComputedStyle([...tree.querySelectorAll('.tpw-toast')].find((el) => el.textContent === 'No such file')).position"), 'fixed')


@both
def the_colours_come_with_the_sheet(ed, mode):
    """The one sheet in the shadow root is enough: its colours are not left to
    the page's root element, which the rules in there do not reach."""
    shadow(ed, mode)
    ed.js("document.querySelector('link[href*=treapwriter]').remove()")
    eq(ed.js("getComputedStyle($('.tpw-dom')).getPropertyValue('--tpw-text') !== ''"), True)


if __name__ == '__main__':
    run()
