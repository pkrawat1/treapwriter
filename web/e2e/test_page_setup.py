"""Paper, margins, headers and footers: the dialog, who may use it, and what is
on the sheets and in the files that come out of it."""
import re

from harness import FIREFOX, eq, run, test
from pdf import page_sizes, page_texts
from test_export import DOCX, download, open_menu, pick_file, wait_frames
from test_print import embed, paras

DIALOG = '.tpw-page-dialog'
SETUP = "(async () => (await import('/src/index.js')).getPageSetup(tpw.view))()"


def set_up(ed, changes, view='tpw.view'):
    return ed.js(f"async (c) => (await import('/src/index.js')).setPageSetup({view}, c)", changes)


def fill(ed, name, text):
    """Types over the field with this name; `name` may start with its group."""
    ed.js("""(name) => {
      const at = name.split(': ');
      const root = [...document.querySelectorAll('.tpw-page-dialog fieldset')].find((f) => at[1] && f.querySelector('legend').textContent.startsWith(at[0])) ?? document.querySelector('.tpw-page-dialog');
      const label = [...root.querySelectorAll('label')].find((l) => l.textContent === at.at(-1));
      const input = label.querySelector('input');
      input.focus();
      input.select();
    }""", name)
    ed.type(text)


def open_dialog(ed):
    open_menu(ed)
    ed.page.click('.tpw-file-menu >> text=Page setup')
    ed.page.wait_for_selector(DIALOG)


def printed(ed):
    data = ed.page.pdf(prefer_css_page_size=True)
    return page_sizes(data), [re.sub(r'\s+', ' ', t) for t in page_texts(data)]


@test
def a_writer_sets_the_pages_with_the_keyboard(ed):
    ed.open()
    ed.js("document.documentElement.lang = 'de-DE'")
    ed.caret('Lists', 2)
    steps = ed.js('tpw.editor.undoStep()')
    blocks = ed.leaves()
    open_dialog(ed)
    eq(ed.js("document.activeElement.closest('label').textContent.startsWith('Paper size')"), True)
    assert '29,7 cm' in ed.js("document.activeElement.selectedOptions[0].textContent"), 'centimetres, as German has them'
    ed.type('A5')
    ed.press('Tab')
    ed.press('ArrowRight')
    fill(ed, 'Margins: Left', '3,5')
    eq(ed.js("document.querySelectorAll('.tpw-page-dialog select')[1].value"), 'custom')
    fill(ed, 'Header: Left', 'My essay')
    fill(ed, 'Footer: Middle', 'Page ')
    ed.page.click('[data-field=page]')
    ed.type(' of ')
    ed.page.click('[data-field=pages]')
    ed.press('Enter')
    ed.page.wait_for_function(f"!document.querySelector('{DIALOG}')")
    got = ed.js(SETUP)
    eq([got['paper'], got['landscape'], got['margins']['left'], got['margins']['top'], got['header']['left'], got['footer']['center']],
       ['A5', True, 35, 20, 'My essay', 'Page {page} of {pages}'])
    assert ed.js('tpw.view.hasFocus()')
    eq(ed.leaves(), blocks)
    ed.press('Mod+z')
    eq(ed.js('tpw.editor.undoStep()'), steps)
    eq(ed.js('tpw.editor.pageSetup()'), {})
    ed.press('Mod+Shift+z')
    eq(ed.js(SETUP), got)
    eq(ed.leaves(), blocks)


@test
def the_dialog_refuses_what_leaves_no_room_and_escape_changes_nothing(ed):
    ed.open()
    ed.js("document.documentElement.lang = 'en-US'")
    open_dialog(ed)
    assert '8.27 \u00d7 11.69 in' in ed.js("document.activeElement.selectedOptions[0].textContent")
    for value in ('9', 'x', '-1'):
        fill(ed, 'Margins: Left', value)
        ed.press('Enter')
        eq(ed.js("[document.querySelector('.tpw-page-error').textContent.length > 0, document.activeElement.getAttribute('aria-invalid')]"), [True, 'true'])
    fill(ed, 'Margins: Left', '1')
    fill(ed, 'Number of the first page', '1.5')
    ed.press('Enter')
    eq(ed.js("document.activeElement.classList.contains('tpw-page-number')"), True)
    ed.press('Escape')
    ed.page.wait_for_function(f"!document.querySelector('{DIALOG}')")
    eq(ed.js('[Object.keys(tpw.editor.pageSetup()).length, tpw.view.hasFocus()]'), [0, True])
    # Nothing was changed, so there is nothing to undo.
    open_dialog(ed)
    ed.page.click('.tpw-page-apply')
    ed.page.wait_for_function(f"!document.querySelector('{DIALOG}')")
    eq(ed.js('[Object.keys(tpw.editor.pageSetup()).length, tpw.view.canUndo()]'), [0, False])


@test
def nobody_sets_the_pages_of_a_locked_document(ed):
    ed.open()
    open_dialog(ed)
    ed.js('tpw.view.setReadOnly(true)')
    ed.page.wait_for_function(f"!document.querySelector('{DIALOG}')")
    open_menu(ed)
    eq(ed.js("[...document.querySelectorAll('.tpw-file-menu button')].find((b) => b.textContent.startsWith('Page setup')).disabled"), True)
    ed.press('Escape')
    eq(ed.js("(async () => (await import('/src/index.js')).openPageSetup(tpw.view))()"), False)
    eq(set_up(ed, {'paper': 'A5'}), False)
    eq(ed.js('tpw.editor.pageSetup()'), {})


@test
def it_is_no_suggestion(ed):
    ed.open()
    ed.js("tpw.view.setMode('suggest')")
    before = ed.html()
    eq(set_up(ed, {'paper': 'A5'}), True)
    eq(ed.js(SETUP)['paper'], 'A5')
    eq(ed.html(), before)


@test
def it_stays_when_all_the_text_goes(ed):
    ed.open()
    set_up(ed, {'paper': 'A5', 'header': {'left': 'Mine'}})
    want = ed.js(SETUP)
    ed.caret('Lists')
    ed.press('Mod+a')
    ed.press('Delete')
    eq(ed.js(SETUP), want)
    ed.type('New')
    ed.press('Enter')
    ed.type('text')
    ed.press('Mod+a')
    ed.js("""() => {
      const dt = new DataTransfer();
      dt.setData('text/html', '<h1 data-x-tpw-page-size="A3">Other</h1><p>words</p>');
      tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    eq(ed.texts()[0], 'Other')
    eq(ed.js(SETUP), want)


@test
def another_document_does_not_get_it(ed):
    ed.open()
    set_up(ed, {'paper': 'A5'})
    pick_file(ed, 'Open file (replace', 'a.md', '# Hi\n\nthere')
    ed.page.wait_for_function("tpw.view.leaves[0].text === 'Hi'")
    eq(ed.js('tpw.editor.pageSetup()'), {})


SHEETS = [
    ({'paper': 'A5'}, [148, 210]),
    ({'paper': 'Letter', 'landscape': True}, [279, 216]),
    ({'paper': 'Legal', 'margins': {'left': 60}}, [216, 356]),
    ({'paper': 'A3', 'landscape': True}, [420, 297]),
    ({'paper': {'width': 176, 'height': 250}, 'margins': {'top': 5, 'right': 5, 'bottom': 5, 'left': 5}}, [176, 250]),
]
LINES = {'header': {'left': 'Left {title}', 'right': 'Right'}, 'footer': {'center': 'Page {page} of {pages}'}}


@test(backends=['wasm'])
def each_sheet_has_the_text_and_its_header(ed):
    cells = '\u03b1\u03b2\u03b3\u03b4\u03b5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc'
    wide = ''.join(f'<td>{c}</td>' for c in cells)
    doc = ('<h1>Report</h1><nav data-tpw-toc></nav><p>before<sup><a href="#n1" role="doc-noteref">1</a></sup></p>'
           f'<table><tr>{wide}</tr></table>' + paras(150) + '<section role="doc-endnotes"><ol><li id="n1"><p>the note</p></li></ol></section>')
    for changes, size in SHEETS:
        embed(ed, doc)
        ed.js("document.querySelector('h1').remove()")
        assert set_up(ed, {**changes, **LINES}, 'ed.view')
        sizes, pages = printed(ed)
        eq({tuple(s) for s in sizes}, {tuple(size)}, str(changes))
        text = ' '.join(pages)
        eq([int(n) for n in re.findall(r'para (\d+) end', text)], list(range(150)))
        eq(re.findall('[\u03b1-\u03bc]', text), list(cells), str(changes))
        assert 'the note' in pages[-1], pages[-1]
        for i, page in enumerate(pages):
            if FIREFOX:
                assert 'Left Report' not in page
            else:
                assert 'Left Report' in page and 'Right' in page and f'Page {i + 1} of {len(pages)}' in page, page
        # The page is as it was, and Firefox says what it cannot do.
        eq(ed.js("document.adoptedStyleSheets.filter((s) => s.cssRules[0]?.cssText.startsWith('@page')).length"), 0)
        said = ed.js("[...document.querySelectorAll('.tpw-toast:not([hidden])')].map((t) => t.textContent).join()")
        eq('does not print headers' in said, FIREFOX)


@test(backends=['wasm'])
def the_first_page_can_be_another_and_have_any_number(ed):
    ed.open()
    ed.js("(t) => tpw.ed.setHTML(t)", paras(150))
    set_up(ed, {**LINES, 'differentFirst': True, 'firstNumber': 7, 'firstFooter': {'left': 'Cover'}})
    sizes, pages = printed(ed)
    eq(sizes[0], [210, 297])
    if FIREFOX:
        return
    eq(['Right' in p for p in pages], [False] + [True] * (len(pages) - 1))
    assert 'Cover' in pages[0] and 'Cover' not in pages[1]
    assert f'Page 8 of {len(pages)}' in pages[1], pages[1]
    # The browser puts none of its own lines beside ours.
    both = page_texts(ed.page.pdf(prefer_css_page_size=True, display_header_footer=True))
    assert not any('dom.html' in p or 'DOM view' in p for p in both), both[0]
    # An empty first page, from 0: the next one is 1.
    set_up(ed, {'firstFooter': {'left': ''}, 'firstNumber': 0})
    _, pages = printed(ed)
    assert 'Page' not in pages[0] and 'Page 1 of' in pages[1], pages[:2]


@test(backends=['wasm'])
def a_document_without_one_prints_as_ever(ed):
    ed.open()
    # Firefox takes the size of the sheet from no page with a name.
    if not FIREFOX:
        eq(printed(ed)[0][0], [210, 297])
    embed(ed, paras(3), css='@page { size: 100mm 120mm }')
    eq(printed(ed)[0][0], [100, 120])


TWO = """async (backend) => {
  document.body.insertAdjacentHTML('afterbegin', '<button id="mine">Of the page</button><div id="bar"></div>');
  const make = (parent, doc, options) => treapwriter.createEditor({ parent: document.getElementById(parent), backend, doc, ...options });
  window.one = await make('host', '<p>of the first</p>', { toolbar: document.getElementById('bar') });
  window.two = await make('second', '<p>of the second</p>', { print: false });
  const button = document.body.appendChild(document.createElement('button'));
  const input = document.body.appendChild(document.createElement('input'));
  button.id = 'file';
  input.type = 'file';
  window.files = treapwriter.attachExport(() => two.view, button, input);
}"""


def two(ed):
    embed(ed, '<p>gone</p>')
    ed.js('ed.destroy()')
    ed.js(TWO, ed.backend)
    set_up(ed, {'paper': 'A5', 'footer': {'left': 'Foot of one'}}, 'one.view')
    set_up(ed, {'paper': 'A4', 'landscape': True, 'header': {'left': 'Head of two'}}, 'two.view')


ONES, TWOS = [148, 210], [297, 210]


def is_on(ed, size, line, why):
    """That all is printed on `size`, with `line` and no other editor's."""
    sizes, pages = printed(ed)
    eq({tuple(s) for s in sizes}, {tuple(size)}, why)
    text = ' '.join(pages)
    assert 'of the first' in text and 'of the second' in text, text
    if not FIREFOX:
        eq([x for x in ('Foot of one', 'Head of two') if x in text], [line] if line else [], why)


@test(backends=['wasm'])
def of_several_editors_the_one_with_the_focus_has_its_paper(ed):
    two(ed)
    ed.js('one.focus()')
    is_on(ed, ONES, 'Foot of one', 'the first')
    ed.js('two.focus()')
    is_on(ed, TWOS, 'Head of two', 'the second')
    ed.js("document.querySelector('#bar [data-cmd=style]').focus()")
    is_on(ed, ONES, 'Foot of one', 'its toolbar is somewhere else')
    ed.js("document.getElementById('file').focus()")
    is_on(ed, TWOS, 'Head of two', 'the button of its File menu')


@test(backends=['wasm'])
def the_page_around_several_editors_is_on_its_own_paper(ed):
    two(ed)
    ed.page.add_style_tag(content='@page { size: 100mm 120mm }')
    for focus in ("document.activeElement.blur()", "document.getElementById('mine').focus()"):
        ed.js(focus)
        is_on(ed, [100, 120], None, focus)
    # A second one that nobody sees is not on paper either.
    ed.js("(document.getElementById('second').hidden = true, document.getElementById('second').style.display = 'none')")
    eq(printed(ed)[0][0], ONES, 'one shows')
    ed.js("document.getElementById('second').style.display = ''")
    ed.js('two.destroy()')
    eq(printed(ed)[0][0], ONES, 'one is left')


@test(backends=['wasm'])
def printing_from_a_file_menu_is_for_its_editor(ed):
    two(ed)
    ed.js('window.print = () => {}')
    ed.js('one.focus()')
    ed.js('files.print()')
    is_on(ed, TWOS, 'Head of two', 'asked')
    is_on(ed, ONES, 'Foot of one', 'the next time the focus says')
    # The browser never got to it, and then the user prints something else.
    ed.js('files.print()')
    ed.press('Shift')
    is_on(ed, ONES, 'Foot of one', 'given up')


EVIL = '"}</style><img src=x onerror="window.hit=1"><script>window.hit=1</script>\\'


@test
def what_a_peer_puts_there_is_text(ed):
    ed.open()
    ed.js("""(evil) => {
      for (const [k, v] of Object.entries({ hl: evil, fm: '</style><b>', size: 'A4;} body{display:none}', margins: '1mm;}' })) tpw.editor.setBlockAttrAt(0, 'x-tpw-page-' + k, v, 9, 0);
    }""", EVIL)
    _, pages = printed(ed)
    assert 'Lists' in ' '.join(pages)
    if not FIREFOX:
        assert '<script>window.hit=1</script>' in pages[0].replace(' ', ''), pages[0]
    _, data = download(ed, 'Export as HTML')
    html = data.decode()
    assert 'onerror' not in html.replace('\\', '') or '<img src=x' not in html
    eq(html.count('</style>'), 1)
    open_dialog(ed)
    eq(ed.js(f"[...document.querySelectorAll('{DIALOG} input')].some((i) => i.value.includes('<script>'))"), True)
    eq(ed.js('window.hit'), None)


@test(backends=['wasm'])
def a_saved_page_prints_like_the_document(ed):
    ed.open()
    set_up(ed, {'paper': 'A5', 'landscape': True, **LINES})
    html = download(ed, 'Export as HTML')[1].decode()
    ed.page.goto('about:blank')
    ed.js("(html) => { document.open(); document.write(html); document.close(); }", html)
    sizes, pages = printed(ed)
    eq(sizes[0], [210, 148])
    if not FIREFOX:
        assert f'Page 1 of {len(pages)}' in pages[0] and 'Left' in pages[0], pages[0]


@test
def a_word_file_brings_its_pages_and_takes_them_along(ed):
    ed.open()
    want = {'paper': 'A5', 'landscape': True, **LINES, 'differentFirst': True, 'firstHeader': {'center': 'Cover'}, 'firstNumber': 3}
    set_up(ed, want)
    setup = ed.js(SETUP)
    data = download(ed, 'Export as Word')[1]
    ed.open()
    pick_file(ed, 'Open file (replace', 'essay.docx', data, DOCX)
    ed.page.wait_for_function("tpw.editor.page()")
    wait_frames(ed)
    eq(ed.js(SETUP), setup)
    open_dialog(ed)
    fill(ed, 'Header: Left', 'Changed')
    ed.press('Enter')
    ed.page.wait_for_function(f"!document.querySelector('{DIALOG}')")
    eq(ed.js('Object.keys(tpw.editor.pageSetup())'), ['x-tpw-page-hl'])
    data = download(ed, 'Export as Word')[1]
    ed.open()
    pick_file(ed, 'Open file (replace', 'essay.docx', data, DOCX)
    ed.page.wait_for_function("tpw.editor.page()")
    wait_frames(ed)
    eq(ed.js(SETUP), {**setup, 'header': {**setup['header'], 'left': 'Changed'}})


@test(touch=(360, 640))
def it_fits_a_phone_and_reads_from_the_right(ed):
    ed.open()
    ed.js("Object.assign(document.documentElement, { lang: 'he', dir: 'rtl' })")
    ed.js("import('/src/index.js').then((m) => m.openPageSetup(tpw.view))")
    ed.page.wait_for_selector(DIALOG)
    ed.js(f"document.querySelector('{DIALOG} [type=checkbox]').click()")
    got = ed.js(f"""(() => {{
      const el = document.querySelector('{DIALOG}'), box = el.getBoundingClientRect(), body = el.querySelector('.tpw-page-body');
      const x = (n) => el.querySelectorAll('fieldset')[2].querySelectorAll('input')[n].getBoundingClientRect().left;
      const all = [...el.querySelectorAll('input, select, button')].map((c) => c.getBoundingClientRect());
      return [box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight, body.scrollWidth <= body.clientWidth,
        all.every((r) => r.left >= box.left && r.right <= box.right), getComputedStyle(el).direction, x(0) < x(1) && x(1) < x(2)];
    }})()""")
    eq(got, [True, True, True, 'rtl', True])


@test
def an_embedded_editor_has_it_in_its_insert_menu(ed):
    embed(ed, '<p>one</p>')
    ed.js("ed.view.focus()")
    ed.js("[...document.querySelectorAll('.tpw-toolbar button')].find((b) => /^Insert( and outline)?$/.test(b.getAttribute('aria-label') ?? '')).click()")
    ed.js("[...document.querySelectorAll('[role=menuitem], [role=menuitemcheckbox]')].find((b) => b.textContent.startsWith('Page setup')).click()")
    ed.page.wait_for_selector(DIALOG)
    fill(ed, 'Header: Middle', 'Here')
    ed.press('Enter')
    ed.page.wait_for_function(f"!document.querySelector('{DIALOG}')")
    eq(ed.js("ed.editor.pageSetup()"), {'x-tpw-page-hm': 'Here'})
    assert ed.js('ed.view.hasFocus()')
    ed.js("import('/src/index.js').then((m) => m.openPageSetup(ed.view))")
    ed.page.wait_for_selector(DIALOG)
    ed.js('ed.destroy()')
    eq(ed.js(f"document.querySelector('{DIALOG}')"), None)


if __name__ == '__main__':
    run()
