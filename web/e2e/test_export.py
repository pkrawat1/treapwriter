"""File menu: export to Markdown, HTML and Word, open and insert files as one
undo step, and the print stylesheet with a virtualized document."""
import base64
import io
import os
import re
import sys
import zipfile
from xml.etree import ElementTree

sys.path.insert(0, os.path.dirname(__file__))
from harness import BASE, test, run, eq  # noqa: E402

DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'


def open_menu(ed):
    ed.page.click('#file-btn')
    ed.page.wait_for_selector('.tpw-file-menu:not([hidden])')


def download(ed, label):
    open_menu(ed)
    with ed.page.expect_download() as info:
        ed.page.click(f'.tpw-file-menu >> text={label}')
    dl = info.value
    with open(dl.path(), 'rb') as f:
        return dl.suggested_filename, f.read()


def pick_file(ed, label, name, content, mime='text/plain'):
    open_menu(ed)
    with ed.page.expect_file_chooser() as info:
        ed.page.click(f'.tpw-file-menu >> text={label}')
    info.value.set_files({'name': name, 'mimeType': mime, 'buffer': content if isinstance(content, bytes) else content.encode()})


def wait_frames(ed, n=3):
    ed.js(f"""new Promise((r) => {{ let k = {n}; const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); }})""")


@test
def file_menu_is_keyboard_operable(ed):
    ed.open()
    eq(ed.js("document.getElementById('file-btn').getAttribute('aria-expanded')"), 'false')
    open_menu(ed)
    eq(ed.js("document.getElementById('file-btn').getAttribute('aria-expanded')"), 'true')
    items = ed.js("[...document.querySelectorAll('.tpw-file-menu [role=menuitem]')].map((b) => b.textContent)")
    eq(len(items), 8)
    eq(ed.js("document.activeElement.textContent"), items[0])
    ed.page.keyboard.press('ArrowDown')
    eq(ed.js("document.activeElement.textContent"), items[1])
    ed.page.keyboard.press('ArrowUp')
    ed.page.keyboard.press('ArrowUp')
    eq(ed.js("document.activeElement.textContent"), items[-1], 'wraps')
    ed.page.keyboard.press('Escape')
    assert ed.js("document.querySelector('.tpw-file-menu').hidden")
    eq(ed.js("document.activeElement.closest('#editor') !== null"), True, 'focus returns to the editor')


@test
def exports_markdown(ed):
    ed.open()
    name, data = download(ed, 'Export as Markdown')
    eq(name, 'treapwriter-dom-view.md')
    md = data.decode()
    assert md.startswith('# Treapwriter DOM view\n'), md[:80]
    assert '**bold**' in md and '*italic*' in md and '<u>underlined</u>' in md and '`code`' in md, md[:400]
    assert '\n- Bullets group into one list\n' in md
    assert '\n1. Numbered items count themselves\n' in md
    assert '\n> A quote line.' in md
    # The seed's table has a header row and a separator.
    assert '| Name | Role | Notes |\n| --- | --- | --- |' in md, md
    assert '[image: sample]' in md, 'an SVG cannot be embedded, so its alt text stays'


@test
def exports_html(ed):
    ed.open()
    name, data = download(ed, 'Export as HTML')
    eq(name, 'treapwriter-dom-view.html')
    html = data.decode()
    assert html.startswith('<!doctype html>')
    assert '<title>Treapwriter DOM view</title>' in html
    assert '<h1>Treapwriter DOM view</h1>' in html
    assert '<table' in html and '<strong>bold</strong>' in html
    # It opens in a browser: load it and count headings.
    page2 = ed.page.context.new_page()
    page2.set_content(html)
    assert page2.evaluate("document.querySelectorAll('h1,h2').length") >= 2
    page2.close()


@test
def exports_docx(ed):
    ed.open()
    # A raster image, so the media part is exercised.
    png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    ed.js("(src) => { const e = tpw.editor; e.applyEdit(e.len(), e.len(), `\\n![dot](${src})`, 1, 0, 0); tpw.view._sync(); }", png)
    name, data = download(ed, 'Export as Word')
    eq(name, 'treapwriter-dom-view.docx')
    z = zipfile.ZipFile(io.BytesIO(data))
    eq(z.testzip(), None)
    names = z.namelist()
    for part in ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml', 'word/numbering.xml', 'word/_rels/document.xml.rels']:
        assert part in names, (part, names)
        ElementTree.fromstring(z.read(part))
    root = ElementTree.fromstring(z.read('word/document.xml'))
    styles = [p.attrib.get(W + 'val') for p in root.iter(W + 'pStyle')]
    assert 'Heading1' in styles and 'Quote' in styles and 'ListParagraph' in styles, styles
    assert root.find(f'.//{W}tbl') is not None
    texts = ''.join(t.text or '' for t in root.iter(W + 't'))
    assert 'Treapwriter DOM view' in texts and 'Name' in texts, texts[:200]
    assert any(n.startswith('word/media/image') for n in names), names
    try:
        import docx  # noqa: F401
    except ImportError:
        return {'python-docx': 'not installed, structural checks only'}
    d = docx.Document(io.BytesIO(data))
    assert len(d.tables) == 1 and d.paragraphs[0].text == 'Treapwriter DOM view'
    return {'python-docx': 'opened'}


@test
def open_markdown_file_replaces_the_document_in_one_undo_step(ed):
    ed.open()
    before = ed.leaves()
    pick_file(ed, 'Open file', 'notes.md', '# Imported\n\nSome **bold** text.\n\n- a\n- b\n\n| x | y |\n| - | - |\n| 1 | 2 |\n', 'text/markdown')
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text === 'Imported')")
    leaves = ed.leaves()
    eq(leaves[0][:2], [1, 'Imported'])
    texts = ed.texts()
    assert 'Treapwriter DOM view' not in texts, 'old content is gone'
    assert ['Some bold text.'] == [t for t in texts if t.startswith('Some')], texts
    kinds = [k for k, t, d in leaves if t in ('a', 'b')]
    eq(kinds, [9, 9])
    assert any(d > 0 and t == '2' for _, t, d in leaves), 'table cells imported'
    ed.js('tpw.view.focus()')
    ed.press('Mod+z')
    # The mock does not undo block kind changes, so it is held to the text.
    if ed.backend == 'wasm':
        eq(ed.leaves(), before)
    else:
        eq(ed.texts(), [t for _, t, _ in before])
    ed.press('Mod+Shift+z')
    eq(ed.texts()[0], 'Imported')


@test
def an_opened_file_shows_its_first_page(ed):
    """On a page with text and on an empty one, and with the caret there."""
    text = '# Report\n\n' + '\n\n'.join(f'Paragraph {i} of the report.' for i in range(150))
    for blank in (False, True):
        ed.open()
        if blank:
            ed.js("tpw.editor.load('', 0); tpw.view.refresh()")
        pick_file(ed, 'Open file', 'report.md', text, 'text/markdown')
        ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text === 'Report')")
        wait_frames(ed)
        eq(ed.js('tpw.view.scroller.scrollTop'), 0, f'blank page: {blank}')
        top = ed.leaf('Report')['start']
        eq(ed.sel(), {'anchor': top, 'head': top})
        ed.type('My ')
        eq(ed.texts()[0], 'My Report')


@test
def insert_html_file_goes_in_at_the_caret(ed):
    ed.open()
    before = ed.texts()
    ed.caret('Bullets group', None)
    pick_file(ed, 'Insert file', 'page.html', '<h3>From HTML</h3><p>made <em>of</em> markup</p>', 'text/html')
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text.includes('From HTML'))")
    texts = ed.texts()
    assert 'Treapwriter DOM view' in texts, 'rest of the document stays'
    # The first pasted block joins the bullet the caret was in; the rest follows.
    assert 'Bullets group into one listFrom HTML' in texts, texts
    assert 'made of markup' in texts, texts
    ed.js('tpw.view.focus()')
    ed.press('Mod+z')
    eq(ed.texts(), before)


@test
def unsupported_file_is_refused_with_a_notice(ed):
    ed.open()
    before = ed.leaves()
    pick_file(ed, 'Open file', 'letter.docx', 'PK', 'application/zip')
    ed.page.wait_for_selector('.tpw-toast:not([hidden])')
    assert 'docx' in ed.page.inner_text('.tpw-toast')
    eq(ed.leaves(), before)
    pick_file(ed, 'Open file', 'letter.pdf', '%PDF', 'application/pdf')
    ed.page.wait_for_function("document.querySelector('.tpw-toast').textContent.includes('.pdf')")
    eq(ed.leaves(), before)


@test
def a_file_that_is_not_what_its_name_says_is_refused_with_the_reason(ed):
    ed.open()
    before = ed.leaves()
    sheet = io.BytesIO()
    with zipfile.ZipFile(sheet, 'w') as z:
        z.writestr('xl/workbook.xml', '<x/>')
    for name, data, why in [
        ('locked.docx', b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1' + bytes(600), 'has a password or is in the old .doc format'),
        ('scan.docx', b'%PDF-1.7 ' + b'x' * 100, 'not a Word document'),
        ('sheet.docx', sheet.getvalue(), 'not a Word document'),
        ('blank.docx', b'', 'nothing to import'),
        ('japanese.txt', 'こんにちは世界'.encode('shift_jis'), 'Save it as UTF-8'),
        ('program.txt', bytes(range(256)), 'Save it as UTF-8'),
        ('letter.doc', b'\xd0\xcf', '.docx'),
        ('letter', b'text', 'no type in its name'),
    ]:
        ed.js("document.querySelector('.tpw-toast').textContent = ''")
        pick_file(ed, 'Open file', name, data, 'application/octet-stream')
        ed.page.wait_for_function("document.querySelector('.tpw-toast').textContent")
        assert why in ed.js("document.querySelector('.tpw-toast').textContent"), (name, ed.js("document.querySelector('.tpw-toast').textContent"))
        eq(ed.leaves(), before, name)


@test
def text_in_an_older_encoding_opens_with_its_letters(ed):
    ed.open()
    for name, data in [
        ('a.txt', 'Où est le café déjà vu ? Première ligne'.encode('cp1252')),
        ('b.html', '<meta http-equiv="Content-Type" content="text/html; charset=windows-1251"><p>Привет, мир</p>'.encode('cp1251')),
        ('c.txt', 'Größe 12 €'.encode('utf-16')),
    ]:
        want = {'a.txt': 'Où est le café déjà vu ? Première ligne', 'b.html': 'Привет, мир', 'c.txt': 'Größe 12 €'}[name]
        pick_file(ed, 'Open file', name, data, 'application/octet-stream')
        ed.page.wait_for_function('(t) => tpw.view.leaves[0].text === t', arg=want)


def fixture(name):
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'test', 'fixtures', name), 'rb') as f:
        return f.read()


def outside_requests(ed):
    """Requests to anywhere but the test server, from now on."""
    seen = []
    ed.page.on('request', lambda r: None if r.url.startswith((BASE, 'data:', 'blob:')) else seen.append(r.url))
    return seen


@test
def open_word_file_replaces_the_document_in_one_undo_step(ed):
    ed.open()
    before = ed.leaves()
    outside = outside_requests(ed)
    pick_file(ed, 'Open file', 'report.docx', fixture('word-lists-table.docx'), DOCX)
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text === '\u00dcberschrift')")
    leaves = ed.leaves()
    eq(leaves[0][:2], [1, '\u00dcberschrift'])
    assert 'Treapwriter DOM view' not in ed.texts(), 'old content is gone'
    eq([(k, t) for k, t, d in leaves if t in ('First', 'Nested', 'Bullet')], [(10, 'First'), (10, 'Nested'), (9, 'Bullet')])
    spans = ed.js("[...document.querySelectorAll('#editor td')].map((td) => [td.innerText.trim(), td.colSpan, td.rowSpan])")
    # The mock has no merged cells.
    if ed.backend == 'wasm':
        assert ['Wide', 2, 1] in spans and ['Tall', 1, 3] in spans, spans
    eq(ed.js("[...document.querySelectorAll('#editor img')].map((i) => [i.src.slice(0, 15), i.alt])"), [['data:image/png;', 'A dot']])
    eq(ed.js("[...document.querySelectorAll('#editor a')].map((a) => a.href)"), ['https://example.com/a', 'https://example.com/f'])
    notice = ed.page.inner_text('.tpw-toast')
    assert ed.page.is_visible('.tpw-toast') and 'text boxes, now in the text (1)' in notice and 'footnotes' in notice, notice
    eq(outside, [], 'nothing the file links to is fetched')
    ed.js('tpw.view.focus()')
    ed.press('Mod+z')
    # The mock does not undo block kind changes, so it is held to the text.
    if ed.backend == 'wasm':
        eq(ed.leaves(), before)
    else:
        eq(ed.texts(), [t for _, t, _ in before])
    ed.press('Mod+Shift+z')
    eq(ed.texts()[0], '\u00dcberschrift')


@test
def a_file_opened_on_a_blank_page_is_not_undone(ed):
    files = [('a.docx', fixture('word-tracked-changes.docx'), 'Kept added removed end.'), ('a.html', '<h1>Hello</h1><p>there</p>', 'Hello')]
    for name, content, first in files:
        ed.open()
        ed.js("tpw.editor.load('', 0); tpw.editor.clearHistory(); tpw.view.refresh()")
        eq(ed.texts(), [''])
        pick_file(ed, 'Open file', name, content, DOCX)
        ed.page.wait_for_function('(t) => tpw.view.leaves[0].text === t', arg=first)
        eq(ed.js('tpw.view.canUndo()'), False)
        texts = ed.texts()
        ed.js('tpw.view.focus()')
        ed.press('Mod+z')
        eq(ed.texts(), texts)
        ed.type('x')
        eq(ed.texts(), ['x' + texts[0], *texts[1:]], 'the caret is at the start of what was opened, as in Word')
        ed.press('Mod+z')
        eq(ed.texts(), texts)


@test
def insert_word_file_goes_in_at_the_caret(ed):
    ed.open()
    before = ed.texts()
    ed.caret('Type anywhere', None)
    pick_file(ed, 'Insert file', 'changes.docx', fixture('word-tracked-changes.docx'), DOCX)
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text === 'to this.')")
    texts = ed.texts()
    marked = "(tag) => [...tpw.view.root.querySelectorAll(tag)].map((e) => e.textContent)"
    eq([ed.js(marked, 'ins'), ed.js(marked, 'del')], [['added '], ['removed ']], 'its tracked changes are suggestions')
    eq(texts[:len(before) - 1], before[:-1])
    eq(ed.js("tpw.view.root.querySelectorAll('tr.tpw-sug-del').length"), 1, 'also a struck row of a table')
    assert ed.page.is_hidden('.tpw-toast'), 'nothing was left out'
    ed.js('tpw.view.focus()')
    ed.press('Mod+z')
    eq(ed.texts(), before)


@test
def the_notes_of_a_word_file_stay_notes_and_go_back_into_one(ed):
    ed.open()
    pick_file(ed, 'Open file', 'notes.docx', fixture('word-footnotes.docx'), DOCX)
    ed.page.wait_for_function("tpw.view.leaves.at(-1).text === 'At the back.'")
    eq(ed.js("tpw.view.leaves.map((r) => [r.el.dataset.noteNumber ?? '', r.el.innerText.replaceAll('\\n', '')].join(' ').trim())"),
       ['Bees dance1 to talki.', 'Wasps do not*.', 'Ants2', 'The end', '1 See Frisch.', 'Chapter two.', '* Mostly.', '2 Some species.', 'i At the back.'])
    _, data = download(ed, 'Export as Word')
    data = zipfile.ZipFile(io.BytesIO(data))
    parts = {n: data.read(f'word/{n}.xml').decode() for n in ('document', 'footnotes', 'endnotes')}
    eq([parts['document'].count(f'<w:{k}Reference ') for k in ('footnote', 'endnote')], [3, 1])
    eq(['Some species.' in parts['footnotes'], 'At the back.' in parts['endnotes'], 'Mostly' in parts['document']], [True, True, False])


CARDS = """[...document.querySelectorAll('.tpw-comment-card[data-thread]')].map((c) => [
  c.querySelector('.tpw-cc-author').textContent, c.querySelector('.tpw-cc-quote').textContent, c.querySelector('.tpw-cc-body').textContent,
  [...c.querySelectorAll('.tpw-cc-reply')].map((r) => `${r.querySelector('.tpw-cc-author').textContent}: ${r.querySelector('.tpw-cc-body').textContent}`).join()])"""


@test
def comments_in_a_word_file_get_cards_and_go_back_into_one(ed):
    ed.open()
    before = ed.texts()
    pick_file(ed, 'Open file', 'notes.docx', fixture('word-comments.docx'), DOCX)
    ed.page.wait_for_function("document.querySelectorAll('.tpw-comment-card[data-thread]').length === 4")
    cards = ed.js(CARDS)
    eq(cards[0], ['Ada Lovelace', 'quick brown', 'Which fox?\nThere are two.', 'Grace: The brown one & only'])
    eq(cards[1][:3], ['Grace', 'brown fox', 'Overlapping'])
    assert ed.page.is_hidden('.tpw-toast'), 'nothing was left out'
    ed.page.click('.tpw-cc-toggle')
    ed.page.wait_for_selector('.tpw-comment-card.tpw-resolved:has-text("Settled")')

    # What this user adds is by their name, which "You" is not to anyone else.
    ed.js("""() => {
      tpw.comments.user = { id: 'you', name: 'You' };
      const l = tpw.view.leaves[0];
      tpw.comments.addComment('mine', l.start, l.start + 3);
    }""")
    _, data = download(ed, 'Export as Word')
    z = zipfile.ZipFile(io.BytesIO(data))
    said = ElementTree.fromstring(z.read('word/comments.xml'))
    eq([(c.attrib[W + 'author'], ''.join(t.text for t in c.iter(W + 't'))) for c in said if 'mine' in ''.join(t.text for t in c.iter(W + 't'))], [('Alice', 'mine')])
    eq(len(said), 7)
    eq(z.read('word/commentsExtended.xml').decode().count('w15:done="1"'), 1)

    # And back: the threads as they were, with none left from the first file.
    pick_file(ed, 'Open file', 'again.docx', data, DOCX)
    ed.page.wait_for_function("tpw.comments.store.threads.size === 12 && document.querySelectorAll('.tpw-comment-card[data-thread]').length === 6")
    again = ed.js(CARDS)
    assert ['You', 'The', 'mine', ''] in again, again
    eq([c for c in again if c[2] not in ('mine', 'Settled')], cards)
    ed.js('tpw.view.focus()')
    ed.press('Mod+z')
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(ed.texts(), before)
    ed.page.wait_for_function("!document.querySelector('.tpw-comment-card[data-thread]')")


@test
def a_word_file_that_cannot_track_every_suggestion_says_so_and_brings_the_names(ed):
    ed.open()
    ed.js("""async () => {
      const { insertText, toggleMarkRange } = await import('/src/dom/commands.js');
      const { editor, view } = tpw;
      editor.load('one two', 0);
      view.refresh();
      const at = view.index.firstLeaf().start;
      const by = (author) => ({ editor, index: view.index, author, now: Date.now, suggest: { author, time: Date.now(), newId: () => `t${author}` } });
      tpw.boldBy = (author) => { toggleMarkRange(by(author), at, at + 3, author); view.refresh(); };
      insertText(by(7), at + 7, at + 7, ' three');
      tpw.boldBy(1);
    }""")
    _, data = download(ed, 'Export as Word')
    assert ed.page.is_hidden('.tpw-toast'), 'Word can track these'
    ed.js('tpw.boldBy(2)')
    download(ed, 'Export as Word')
    ed.page.wait_for_selector('.tpw-toast:not([hidden])')
    eq(ed.page.inner_text('.tpw-toast'), 'Word cannot track everything that is suggested here: changes of format by several people in one place, now under one name (1).')

    # A file by someone this page knows nothing of.
    z = zipfile.ZipFile(io.BytesIO(data))
    out = io.BytesIO()
    with zipfile.ZipFile(out, 'w') as other:
        for name in z.namelist():
            other.writestr(name, re.sub(rb'w:author="[^"]*"', b'w:author="Ms Frisch"', z.read(name)))
    pick_file(ed, 'Open file', 'marked.docx', out.getvalue(), DOCX)
    ed.page.wait_for_function("tpw.editor.page()?.includes('Ms Frisch')")
    _, again = download(ed, 'Export as Word')
    body = zipfile.ZipFile(io.BytesIO(again)).read('word/document.xml').decode()
    eq(set(re.findall('w:author="([^"]*)"', body)), {'Ms Frisch'})


def report(ed, before=''):
    """The bytes of the report in test/fixtures, which has headers and footers,
    with `before` in front of its text."""
    return base64.b64decode(ed.js("""(before) => import('/test/fixtures/report-docx.mjs').then(({ report, BODY }) => {
      let bin = '';
      for (const c of report({ body: before + BODY })) bin += String.fromCharCode(c);
      return btoa(bin);
    })""", before))


def parts_of(data):
    """The words of each header and footer the sections of a .docx refer to,
    in order, after a look at every part."""
    z = zipfile.ZipFile(io.BytesIO(data))
    eq(z.testzip(), None)
    for name in z.namelist():
        if name.endswith(('.xml', '.rels')):
            ElementTree.fromstring(z.read(name))
    rels = {r.get('Id'): r.get('Target') for r in ElementTree.fromstring(z.read('word/_rels/document.xml.rels'))}
    out = []
    for sect in ElementTree.fromstring(z.read('word/document.xml')).iter(f'{W}sectPr'):
        refs = [e for e in sect if e.tag.endswith('Reference')]
        out.append([''.join(t.text for t in ElementTree.fromstring(z.read(f"word/{rels[next(v for k, v in e.items() if k.endswith('}id'))]}")).iter(f'{W}t')) for e in refs])
    return out


SECTIONS = [['Annual reportSiteIn a table', 'First page', 'Page 1 of 9', 'iiEvenEven'], ['Tables & figures caf\u00e9'], []]


@test
def the_headers_and_footers_of_a_word_file_are_in_the_one_saved(ed):
    ed.open()
    data = report(ed)
    pick_file(ed, 'Open file (replace', 'report.docx', data, DOCX)
    ed.page.wait_for_selector('.tpw-toast:not([hidden])')
    eq(ed.js("document.querySelector('.tpw-toast').textContent"),
       'Headers and footers (5) are not shown here, but stay in the document, in its page setup and in the Word files saved from it. '
       'One or more of them has more than text, such as a picture or a table. The page setup and what you print have the text only. '
       'The page setup and what you print go by the first of the 3 sections of the file. The others are only kept for Word files.')
    assert 'Annual report' not in ed.html()
    eq(parts_of(download(ed, 'Export as Word')[1]), SECTIONS)
    # All the text goes, and the pages stay as they do in Word.
    ed.js('tpw.view.focus()')
    ed.press('Mod+a')
    ed.press('Backspace')
    ed.press('Backspace')
    ed.type('Anew')
    eq(ed.texts(), ['Anew'])
    eq(parts_of(download(ed, 'Export as Word')[1]), SECTIONS[:1])
    # The block that has them can go, here a table at the top.
    cell = '<w:tr><w:tc><w:p><w:r><w:t>In a cell</w:t></w:r></w:p></w:tc></w:tr>'
    pick_file(ed, 'Open file (replace', 'report.docx', report(ed, f'<w:tbl><w:tblGrid><w:gridCol w:w="100"/></w:tblGrid>{cell}</w:tbl>'), DOCX)
    ed.page.wait_for_function("tpw.view.index.firstLeaf().text === 'In a cell'")
    ed.caret('In a cell')
    ed.js("tpw.view.tableOp('deleteTable', 0)")
    eq(ed.texts()[0], 'Summary')
    eq(parts_of(download(ed, 'Export as Word')[1]), SECTIONS)
    # Put into another document it brings its text only.
    pick_file(ed, 'Insert file', 'report.docx', data, DOCX)
    ed.page.wait_for_function("document.querySelector('.tpw-toast').textContent.includes('headers and footers (5)')")


@test
def a_formula_is_an_equation_in_a_word_file_and_a_formula_again(ed):
    ed.open()
    source = r'$$\frac{a+b}{2} = \sqrt{x_1^2}$$'
    ed.js("(s) => { const e = tpw.editor; e.applyEdit(e.len(), e.len(), '\\n' + s, 1, 0, 0); tpw.view._sync(); }", source)
    _, data = download(ed, 'Export as Word')
    xml = zipfile.ZipFile(io.BytesIO(data)).read('word/document.xml').decode()
    assert '<m:f>' in xml and '<m:sSubSup>' in xml and source not in xml
    ed.open()
    pick_file(ed, 'Open file', 'sum.docx', data, DOCX)
    ed.page.wait_for_function("(s) => tpw.view.leaves.at(-1).text === s", arg=source)
    eq(ed.js("[...document.querySelectorAll('#editor .tpw-math')].at(-1).querySelectorAll('.tpw-math-frac, .tpw-math-sqrt, sub, sup').length"), 4)


@test
def a_word_file_is_not_loaded_into_a_view_locked_while_it_was_read(ed):
    ed.open()
    before = ed.leaves()
    ed.js("""(b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      window.done = tpwExport.importFile(new File([bytes], 'a.docx'));
      tpw.view.setReadOnly(true);
    }""", base64.b64encode(fixture('word-lists-table.docx')).decode())
    eq(ed.js('window.done'), False)
    eq(ed.leaves(), before)


@test
def a_file_read_slowly_leaves_the_keyboard_and_the_page_where_the_writer_went(ed):
    start = """(a) => {
      const bytes = Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0));
      const file = new File([bytes], 'a.docx');
      const read = file.arrayBuffer.bind(file);
      file.arrayBuffer = async () => { await new Promise((go) => { window.finish = go; }); return read(); };
      tpw.view.focus();
      window.done = tpwExport.importFile(file, { replace: a.replace });
      if (a.away) document.querySelector('#elsewhere').focus();
    }"""
    for replace in (True, False):
        for away in (True, False):
            ed.open()
            ed.js("document.body.prepend(Object.assign(document.createElement('input'), { id: 'elsewhere' }))")
            ed.js(start, {'b64': base64.b64encode(fixture('word-lists-table.docx')).decode(), 'replace': replace, 'away': away})
            ed.js('window.finish()')
            eq(ed.js('window.done'), True)
            eq(ed.js("document.activeElement.id === 'elsewhere'"), away, f'replace {replace}')
            eq(ed.js('tpw.view.hasFocus()'), not away)
    # Text selected while a file is read stays beside what is inserted.
    ed.open()
    first = ed.js("tpw.view.leaves[0].text")
    ed.js("tpw.view.focus(); tpw.view.setCaret(0)")
    ed.js(start, {'b64': base64.b64encode(fixture('word-lists-table.docx')).decode(), 'replace': False, 'away': False})
    ed.js("(() => { const { start, len } = tpw.view.leaves[0]; tpw.view.setSelection(start, start + len); window.finish(); })()")
    eq(ed.js('window.done'), True)
    assert first in ed.js("tpw.view.leaves.map((r) => r.text).join()"), ed.js("tpw.view.leaves.slice(0, 6).map((r) => r.text)")


@test
def pictures_in_a_word_file_go_through_the_uploader(ed):
    ed.open()
    ed.page.route('https://cdn.example/**', lambda route: route.fulfill(status=200, content_type='image/png', body=b''))
    ed.js("""void tpw.view.use({ name: 'up', uploadImage: async (file) => `https://cdn.example/${file.name}` })""")
    pick_file(ed, 'Open file', 'report.docx', fixture('word-lists-table.docx'), DOCX)
    ed.page.wait_for_function("document.querySelector('#editor img')?.alt === 'A dot'")
    eq(ed.js("document.querySelector('#editor img').src"), 'https://cdn.example/image1.png')
    assert 'data:image' not in ed.js('tpw.editor.textContent(0, tpw.editor.len())')


@test
def print_stylesheet_hides_chrome_and_sets_page_rules(ed):
    ed.open()
    ed.page.emulate_media(media='print')
    cs = ed.js("""(() => {
      const g = (sel, prop) => { const el = document.querySelector(sel); return el ? getComputedStyle(el)[prop] : null; };
      return {
        toolbar: g('.tpw-app-row', 'display'), fmt: g('.tpw-fmt-row', 'display'), status: g('.tpw-statusbar', 'display'),
        body: g('body', 'display'), bodyHeight: g('body', 'height'),
        shadow: g('.tpw-page', 'boxShadow'), margin: g('.tpw-page', 'marginTop'), pad: g('.tpw-page > .tpw-dom', 'paddingLeft'),
        scroller: g('.tpw-scroller', 'overflowY'),
        caret: g('#editor', 'caretColor'),
        h1: g('#editor h1', 'breakAfter'), tr: g('#editor tr', 'breakInside'), pre: g('#editor pre', 'breakInside'),
        quote: g('#editor blockquote', 'breakInside'),
      };
    })()""")
    eq(cs['toolbar'], 'none')
    eq(cs['fmt'], 'none')
    eq(cs['status'], 'none')
    eq(cs['body'], 'block')
    eq(cs['shadow'], 'none')
    eq(cs['margin'], '0px')
    eq(cs['pad'], '0px')
    eq(cs['scroller'], 'visible')
    assert cs['caret'] in ('rgba(0, 0, 0, 0)', 'transparent'), cs['caret']
    eq(cs['h1'], 'avoid')
    eq(cs['tr'], 'avoid')
    eq(cs['pre'], 'avoid')
    eq(cs['quote'], 'avoid')
    # The document is not clipped to the viewport: the page is as tall as its text.
    h = ed.js("document.getElementById('page').getBoundingClientRect().height")
    sh = ed.js("document.getElementById('editor').scrollHeight")
    assert h >= sh - 2, (h, sh)
    pdf = ed.page.pdf(format='A4', print_background=False)
    assert pdf.startswith(b'%PDF')
    ed.page.emulate_media(media='screen')
    eq(ed.js("getComputedStyle(document.querySelector('.tpw-app-row')).display"), 'flex')


@test
def print_keeps_ticks_and_highlights_repeats_header_rows_and_fits_pictures(ed):
    ed.open()
    table = '<table><thead><tr><th>Name</th><th>Role</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>'
    pick_file(ed, 'Open file', 'a.html', '<h1>Printed</h1><p><mark>marked</mark></p>' + table + '<p>x</p><p><img alt="p" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="></p><p>end</p>', 'text/html')
    ed.page.wait_for_function("tpw.view.leaves[0].text === 'Printed'")
    ed.page.emulate_media(media='print')
    got = ed.js("""(() => {
      const of = (sel) => getComputedStyle(document.querySelector(sel));
      return {
        colours: of('#editor').printColorAdjust, widows: of('#editor p').widows,
        head: of('#editor table tr').display, body: of('#editor table tr + tr').display,
        room: parseFloat(of('#editor img').maxHeight) < innerHeight,
      };
    })()""")
    ed.page.emulate_media(media='screen')
    # Firefox has no widows, so its answer is left out.
    eq({k: v for k, v in got.items() if k != 'widows'}, {'colours': 'exact', 'head': 'table-header-group', 'body': 'table-row', 'room': True})
    assert got.get('widows') in ('2', None), got
    eq(ed.js("getComputedStyle(document.querySelector('#editor table tr')).display"), 'table-row')


FILLER = """(n) => {
  const e = tpw.editor;
  e.applyEdit(e.len(), e.len(), '\\n' + Array.from({ length: n }, (_, i) => 'filler line ' + i).join('\\n'), 1, 0, 0);
  tpw.view.virtualizeAbove = 100;
  tpw.view._sync();
}"""


def rendered_leaves(ed):
    return ed.js("tpw.view.rows.filter((r) => r.leaf && !r.spacer).length")


@test
def print_renders_every_block_of_a_virtualized_document(ed):
    ed.page.set_viewport_size({'width': 1200, 'height': 500})
    ed.open()
    ed.js(FILLER, 1500)
    wait_frames(ed)
    total = ed.js("tpw.editor.blockCount()")
    assert ed.js("!!tpw.view._heights"), 'document is virtualized'
    partial = rendered_leaves(ed)
    assert partial < total * 0.5, (partial, total)
    ed.js("window.dispatchEvent(new Event('beforeprint'))")
    ed.page.emulate_media(media='print')
    eq(rendered_leaves(ed), ed.js("tpw.view.index.lastLeaf().idx + 1 - tpw.editor.blocks(0, tpw.editor.blockCount()).filter((b, i, a) => a[i + 1] && a[i + 1].depth > b.depth).length"))
    assert ed.page.inner_text('#editor').count('filler line') == 1500
    # Nothing is hidden by a spacer standing in for unrendered blocks.
    eq(ed.js("document.querySelectorAll('.tpw-spacer').length"), 0)
    # The browser leaves print layout before afterprint fires.
    ed.page.emulate_media(media='screen')
    ed.js("window.dispatchEvent(new Event('afterprint'))")
    wait_frames(ed)
    assert ed.js("!!tpw.view._heights"), 'virtualization is back'
    assert rendered_leaves(ed) < total * 0.5
    eq(ed.js("tpw.view.virtualizeAbove"), 100)


@test
def the_window_comes_back_when_the_browser_does_not_say_that_paper_is_over(ed):
    # In and out of print between two frames, a browser reports no change.
    ed.page.add_init_script("""
      const real = window.matchMedia.bind(window);
      window.paper = false;
      window.matchMedia = (q) => (q !== 'print' ? real(q)
        : { get matches() { return window.paper; }, addEventListener() {}, removeEventListener() {} });
    """)
    ed.open()
    ed.js(FILLER, 1500)
    wait_frames(ed)
    ed.js("window.dispatchEvent(new Event('beforeprint'))")
    assert not ed.js("!!tpw.view._heights"), 'all of it is rendered'
    ed.js("window.paper = true; window.dispatchEvent(new Event('afterprint'))")
    wait_frames(ed)
    assert not ed.js("!!tpw.view._heights"), 'still laid out as on paper'
    ed.js("window.paper = false")
    ed.page.wait_for_function("!!tpw.view._heights", timeout=3000)


@test
def print_of_a_huge_document_shows_a_notice_instead(ed):
    ed.open()
    ed.page.click('#big-btn')
    ed.page.wait_for_function('window.tpw.bigLoadMs', timeout=60000)
    ed.js("window.dispatchEvent(new Event('beforeprint'))")
    ed.page.emulate_media(media='print')
    eq(ed.js("document.querySelectorAll('.tpw-print-notice').length"), 1)
    eq(ed.js("getComputedStyle(document.querySelector('.tpw-print-notice')).display"), 'block')
    assert 'too many to print' in ed.page.inner_text('.tpw-print-notice')
    assert ed.js("!!tpw.view._heights"), 'the huge document stays virtualized'
    ed.js("window.dispatchEvent(new Event('afterprint'))")
    ed.page.emulate_media(media='screen')
    # The browser reports both emulated media changes at its next frames, so
    # the one for print can arrive after afterprint and bring the notice back
    # until the one for screen lands.
    ed.page.wait_for_function("!document.querySelector('.tpw-print-notice')", timeout=3000)


@test
def printing_a_virtualized_document_leaves_the_page_where_it_was(ed):
    ed.open()
    ed.js(FILLER, 1500)
    top = """(() => {
      const t = document.getElementById('scroller').getBoundingClientRect().top;
      const l = tpw.view.leaves.find((x) => x.el.getBoundingClientRect().bottom > t + 1);
      return [l.text, l.el.getBoundingClientRect().top - t];
    })()"""
    for _ in range(12):
        ed.js("document.getElementById('scroller').scrollTop += 700")
        wait_frames(ed)
    before = ed.js(top)
    assert before[0].startswith('filler line'), before
    ed.js("window.dispatchEvent(new Event('beforeprint'))")
    wait_frames(ed)
    ed.js("window.dispatchEvent(new Event('afterprint'))")
    wait_frames(ed)
    after = ed.js(top)
    assert after[0] == before[0] and abs(after[1] - before[1]) <= 1, (before, after)
    assert ed.js("!!tpw.view._heights"), 'virtualization is back'


if __name__ == '__main__':
    run()
