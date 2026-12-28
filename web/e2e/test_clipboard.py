"""Copy and paste on the DOM view through real ClipboardEvent, DragEvent and
DataTransfer objects: Word and Google Docs HTML, plain-text paste, code
blocks, table cells, tables, images and the one-undo-step rule."""
from harness import test, eq, run, MOD

PASTE = """(a) => {
  const dt = new DataTransfer();
  if (a.html) dt.setData('text/html', a.html);
  if (a.text) dt.setData('text/plain', a.text);
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  document.getElementById('editor').dispatchEvent(ev);
  return ev.defaultPrevented;
}"""

PASTE_FIXTURE = """async (name) => {
  const html = await fetch('/test/fixtures/' + name).then((r) => r.text());
  const dt = new DataTransfer();
  dt.setData('text/html', html);
  dt.setData('text/plain', 'fallback');
  document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}"""

COPY = """() => {
  const dt = new DataTransfer();
  document.getElementById('editor').dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
  return { html: dt.getData('text/html'), text: dt.getData('text/plain') };
}"""

CUT = COPY.replace("'copy'", "'cut'")

# A 1x1 PNG.
PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

MAKE_FILE = """(a) => {
  let bytes;
  if (a.size) bytes = new Uint8Array(a.size);
  else bytes = Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0));
  const file = new File([bytes], a.name, { type: 'image/png' });
  const dt = new DataTransfer();
  dt.items.add(file);
  return dt;
}"""


def paste(ed, html='', text=''):
    return ed.js(PASTE, {'html': html, 'text': text})


def end_paragraph(ed):
    """A fresh empty paragraph at the end of the document; returns its start."""
    ed.caret('Type anywhere', None)
    ed.press('Enter')
    return ed.sel()['head']


@test
def a_pasted_word_list_that_looks_different_here_says_so(ed):
    ed.open()
    end_paragraph(ed)
    toast = "[...document.querySelectorAll('.tpw-toast')].filter((t) => !t.hidden && t.textContent).map((t) => t.textContent).join()"
    ed.js(PASTE_FIXTURE, 'word-mixed.html')
    assert 'looks as it did' not in ed.js(toast), 'an ordinary list has nothing to say'
    item = lambda sign, text: f"<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>{sign}<span>&nbsp; </span></span>{text}</p>"
    paste(ed, '<html xmlns:o="urn:schemas-microsoft-com:office:office">' + item('(a)', 'one') + item('(b)', 'two') + item('-', 'dash') + '<p class=MsoNormal><img width=9 height=9 src="file:///C:/clip.png">.</p>')
    said = ed.js(toast)
    assert '(a) or 1.1 (2)' in said and 'dashes or arrows (1)' in said and 'could not be read' in said, said


@test
def paste_word_html(ed):
    ed.open()
    end_paragraph(ed)
    ed.js(PASTE_FIXTURE, 'word-mixed.html')
    leaves = ed.leaves()
    texts = [t for _, t, _ in leaves]
    i = texts.index('Quarterly report')
    eq([k for k, _, _ in leaves[i:i + 2]], [1, 0], 'Word heading and paragraph')
    eq(leaves[i + 1][1], 'Sales were up and costs were down, mostly thanks to the new pricing.')
    j = texts.index('First point')
    eq([(k, t) for k, t, _ in leaves[j:j + 5]], [
        (9, 'First point'), (9, 'Nested point'), (9, 'Second point'), (10, 'Step one'), (10, 'Step two H2O x2'),
    ], 'Word list paragraphs become lists without their marker text')
    attrs = ed.js("(i) => tpw.editor.blocks(i, i + 1)[0].attrs", ed.leaf('Nested point')['idx'])
    eq(attrs.get('indent'), '1', 'Word list level 2 is indent 1')
    for cell in ['Region', 'Total', 'North', '42']:
        assert cell in texts, f'table cell {cell} missing'
    html = ed.html()
    for junk in ['Mso', 'mso-', 'o:p', 'file:']:
        assert junk not in html, f'{junk} leaked into the editor DOM'
    eq(html.count('_Toc'), 1, 'the bookmark that a link in the text leads to')
    eq(ed.js("document.querySelectorAll('#editor h1').length") >= 2, True)
    assert ed.js("[...document.querySelectorAll('#editor strong')].some((e) => e.textContent === 'up')")


@test
def paste_google_docs_html(ed):
    ed.open()
    tables = ed.js("document.querySelectorAll('#editor table').length")
    end_paragraph(ed)
    ed.js(PASTE_FIXTURE, 'gdocs-mixed.html')
    leaves = ed.leaves()
    texts = [t for _, t, _ in leaves]
    i = texts.index('Project notes')
    eq(leaves[i][0], 2)
    eq(ed.js("document.querySelectorAll('#editor h2 strong').length"), 0, 'the docs-internal-guid <b> does not bold')
    eq([(k, t) for k, t, _ in leaves[i + 3:i + 7]], [(9, 'Top item'), (9, 'Sub item'), (9, 'Another top item'), (10, 'Numbered')])
    eq(ed.js("document.querySelectorAll('#editor table').length"), tables + 1, 'the Docs table is a table')
    for cell in ['Merged header', 'A1', 'B1']:
        assert cell in texts
    assert any(t.startswith('![](https://lh7-us.googleusercontent.com/') for t in texts), 'the image is an image block'
    assert 'docs-internal-guid' not in ed.html()


@test
def whole_paste_is_one_undo_step(ed):
    ed.open()
    before = ed.texts()
    ed.caret('Type anywhere', None)
    ed.js(PASTE_FIXTURE, 'gdocs-mixed.html')
    assert len(ed.texts()) > len(before) + 5
    ed.press('Mod+z')
    eq(ed.texts(), before, 'one undo removes the whole rich paste, table included')


@test
def mod_shift_v_pastes_plain_text(ed):
    ed.open()
    ed.caret('Bullets group', None)
    ed.js("""() => document.getElementById('editor').dispatchEvent(new KeyboardEvent('keydown',
      { key: 'V', code: 'KeyV', [/Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey']: true, shiftKey: true, bubbles: true, cancelable: true }))""")
    paste(ed, '<h1>Big</h1><p><b>bold</b></p>', 'Big\nbold')
    r = ed.leaf('Bullets group')
    eq(r['text'], 'Bullets group into one listBig')
    eq(ed.leaf('bold')['kind'], 9, 'the next line stays a list item')
    eq(ed.js("[...document.querySelectorAll('#editor li strong')].length"), 0, 'no formatting came in')


@test
def mod_shift_v_without_a_paste_event_reads_the_clipboard(ed):
    """Chrome on macOS fires no paste for Cmd-Shift-V; the view falls back
    to the async clipboard API (stubbed here, it needs a permission)."""
    ed.open()
    ed.caret('Numbered items', None)
    ed.js("""() => {
      Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, value: async () => 'one\\ntwo' });
      document.getElementById('editor').dispatchEvent(new KeyboardEvent('keydown',
        { key: 'V', code: 'KeyV', [/Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey']: true, shiftKey: true, bubbles: true, cancelable: true }));
    }""")
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text === 'two')", timeout=3000)
    eq(ed.leaf('Numbered items')['text'], 'Numbered items count themselvesone')
    eq(ed.leaf('two')['kind'], 10)


@test
def paste_in_code_block_is_plain(ed):
    ed.open()
    ed.caret('const greet', None)
    paste(ed, '<h1>Head</h1><p><em>x</em> &lt;y&gt;</p>', 'Head\nx <y>')
    code = ed.leaf('const greet')
    assert code['text'].endswith('Head'), code['text']
    eq(code['kind'], 8)
    eq(ed.leaf('x <y>')['kind'], 8, 'the second line is a code line')
    eq(ed.js("document.querySelectorAll('#editor pre em').length"), 0)


def cell_leaves(ed, text):
    """[kind, text] of every block in the cell holding the leaf `text`."""
    return ed.js("""(t) => {
      const e = tpw.editor;
      const g = e.tableAt(tpw.view.leaves.find((r) => r.text.startsWith(t)).start);
      const all = e.blocks(0, e.blockCount());
      const at = tpw.view.leaves.find((r) => r.text.startsWith(t)).idx;
      const c = g.cells.filter((c) => c.index < at).pop();
      const out = [];
      for (let i = c.index + 1; i < all.length && all[i].depth > all[c.index].depth; i++) out.push([all[i].kind, all[i].text]);
      return out;
    }""", text)


@test
def paste_into_table_cell_keeps_blocks(ed):
    ed.open()
    tables = ed.js("document.querySelectorAll('#editor table').length")
    ed.caret('Role', None)
    paste(ed, '<p>T</p><h2>head</h2><ul><li>a</li></ul><table><tr><td>c1</td><td>c2</td></tr></table>', 'T\na')
    if ed.backend == 'mock':
        # A mock cell is one line.
        eq(ed.leaf('Role')['text'], 'RoleT\u2028head\u2028a\u2028c1\tc2')
    else:
        eq(cell_leaves(ed, 'Role'), [[0, 'RoleT'], [2, 'head'], [9, 'a'], [0, 'c1\tc2']])
        eq(ed.js("['h2', 'li'].map((t) => document.querySelectorAll(`#editor td ${t}`).length)"), [1, 1])
    eq(ed.js("document.querySelectorAll('#editor table').length"), tables, 'the pasted table is flattened')
    ed.press('Mod+z')
    eq(ed.leaf('Role')['text'], 'Role', 'one undo step')


@test
def image_pasted_into_a_table_cell_shows_there(ed):
    ed.open()
    cell = ed.js("""(() => {
      const g = tpw.editor.tableAt(tpw.view.leaves.find((r) => r.text === 'Name').start);
      return g.cells.filter((c) => c.row === 1).map((c) => c.pos);
    })()""")
    ed.select(cell[1], cell[1])
    n = ed.js("document.querySelectorAll('#editor td img').length")
    ed.js("""(a) => {
      const dt = (%s)(a);
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'b64': PIXEL, 'name': 'pixel.png'})
    ed.page.wait_for_function("document.querySelectorAll('#editor td img').length === %d" % (n + 1), timeout=5000)
    ed.press('Mod+z')
    eq(ed.js("document.querySelectorAll('#editor td img').length"), n)
    ed.select(cell[0], cell[0])
    paste(ed, f'<img src="data:image/png;base64,{PIXEL}" alt="inline">')
    eq(ed.js("document.querySelectorAll('#editor td img').length"), n + 1, 'an <img> in HTML too')


@test
def code_block_survives_select_all_cut_and_paste(ed):
    ed.open()
    end_paragraph(ed)
    paste(ed, "<p>above</p><pre><code class='language-js'>const a = 1;\n  if (a) b();\n\n}</code></pre><p>below</p>", 'plain')
    want = [[0, 'above', None], [8, 'const a = 1;', 'js'], [8, '  if (a) b();', 'js'], [8, '', 'js'], [8, '}', 'js'], [0, 'below', None]]
    tail = """(n) => {
      const e = tpw.editor;
      return e.blocks(e.blockCount() - n, e.blockCount()).map((b) => [b.kind, b.text, b.attrs?.lang ?? null]);
    }"""
    eq(ed.js(tail, len(want)), want, 'pasted from a page')
    ed.press('Mod+a')
    data = ed.js(CUT)
    eq(ed.texts(), [''], 'cut empties the document')
    paste(ed, data['html'], data['text'])
    eq(ed.js(tail, len(want)), want, 'and back from our own clipboard')


@test
def code_only_document_keeps_its_language_through_cut_and_paste(ed):
    ed.open()
    ed.press('Mod+a')
    ed.js('tpw.view.focus()')
    ed.press('Mod+a')
    ed.press('Backspace')
    ed.js("tpw.editor.setBlockKind(tpw.view.leaves[0].start, tpw.view.leaves[0].start, 0, 1, 0); tpw.view.refresh()")
    paste(ed, "<pre><code class='language-js'>let x;\nlet y;</code></pre>", 'plain')
    ed.press('Mod+a')
    data = ed.js(CUT)
    paste(ed, data['html'], data['text'])
    got = ed.js("tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => [b.kind, b.text, b.attrs?.lang ?? null])")
    eq(got, [[8, 'let x;', 'js'], [8, 'let y;', 'js']])


@test
def paste_falls_back_to_text_when_the_html_reader_throws(ed):
    ed.open()
    end_paragraph(ed)
    ed.js("() => { DOMParser.prototype.parseFromString = () => { throw new Error('test: parser bug'); }; }")
    paste(ed, '<p>rich</p>', 'one\ntwo')
    eq(ed.texts()[-2:], ['one', 'two'])


@test
def own_copy_keeps_every_space_and_tab(ed):
    ed.open()
    start = end_paragraph(ed)
    text = '  lead  two   three\ttabbed '
    ed.js("(a) => { tpw.editor.applyEdit(a.pos, a.pos, a.text, 1, 0); tpw.view.refresh(); }", {'pos': start, 'text': text})
    ed.select(start, start + len(text))
    data = ed.js(COPY)
    eq(data['text'], text)
    assert '\u00a0' in data['html'] and '<span style="white-space:pre">\t</span>' in data['html'], data['html']
    ed.select(start + len(text), start + len(text))
    ed.press('Enter')
    paste(ed, data['html'], data['text'])
    eq(ed.texts()[-2:], [text, text])


@test
def header_row_and_caption_survive(ed):
    ed.open()
    end_paragraph(ed)
    paste(ed, '<table><caption>Table 1</caption><thead><tr><th>h1</th><th>h2</th></tr></thead><tbody><tr><td>a</td><td>b</td></tr></tbody></table>')
    texts = ed.texts()
    eq(texts[-6:], ['Table 1', 'h1', 'h2', 'a', 'b', ''])
    last = "[...document.querySelectorAll('#editor table')].pop()"
    eq(ed.js(f"{last}.dataset.headerRow"), 'true')
    a, b = ed.leaf('h1'), ed.leaf('b')
    ed.select(a['start'], b['start'] + b['len'])
    data = ed.js(COPY)
    assert '<thead><tr><th scope="col"' in data['html'], data['html']
    n = ed.js("document.querySelectorAll('#editor table').length")
    ed.js("(() => { const l = tpw.view.leaves; const r = l[l.length - 1]; tpw.view.setSelection(r.start, r.start); })()")
    paste(ed, data['html'], data['text'])
    eq(ed.js("document.querySelectorAll('#editor table').length"), n + 1)
    eq(ed.js(f"{last}.dataset.headerRow"), 'true', 'our own header row comes back')


@test
def sheets_cell_formatting_reaches_the_text(ed):
    ed.open()
    end_paragraph(ed)
    paste(ed, '<google-sheets-html-origin><table><tbody><tr>'
              '<td style="font-weight:bold;font-style:italic;color:#ff0000;background-color:#ffff00;text-align:right">s1</td>'
              '<td>s2</td></tr></tbody></table>', 's1\ts2')
    row = ed.js("(i) => { const b = tpw.editor.blocks(i, i + 1)[0]; return [b.spans[0][2], b.spans[0][3] ?? null, b.attrs?.align ?? null]; }", ed.leaf('s1')['idx'])
    # A mock cell holds inline content only, so it has no alignment.
    eq(row, [3, {'color': '#ff0000'}, 'right' if ed.backend == 'wasm' else None])
    eq(ed.js("(i) => tpw.editor.blocks(i, i + 1)[0].spans[0][2]", ed.leaf('s2')['idx']), 0)


@test
def pasted_list_nests_from_the_item_it_lands_in(ed):
    ed.open()
    r = ed.leaf('Bullets group')
    ed.js("(p) => { tpw.editor.setBlockAttr(p, p, 'indent', '1', 1, 0); tpw.view.refresh(); }", r['start'])
    ed.caret('Bullets group', None)
    paste(ed, '<ul><li>x1</li><li>x2<ul><li>x3</li></ul></li></ul>', 'x')
    level = lambda t: ed.js("(i) => tpw.editor.blocks(i, i + 1)[0].attrs?.indent ?? '0'", ed.leaf(t)['idx'])
    eq([level('Bullets group'), level('x2'), level('x3')], ['1', '1', '2'])
    # Copying the two nested items brings no empty wrapper bullet.
    a, b = ed.leaf('x2'), ed.leaf('x3')
    ed.select(a['start'], b['start'] + b['len'])
    data = ed.js(COPY)
    eq(data['html'].split('>', 1)[1], '<ul><li>x2<ul><li>x3</li></ul></li></ul>')
    eq(data['text'], '- x2\n  - x3')
    n = len(ed.leaves())
    end_paragraph(ed)
    paste(ed, data['html'], data['text'])
    eq([(k, t) for k, t, _ in ed.leaves()[n:]], [(9, 'x2'), (9, 'x3')])


@test
def url_over_selected_text_links_it(ed):
    ed.open()
    r = ed.leaf('Numbered items')
    ed.select(r['start'], r['start'] + 8)
    paste(ed, text='https://example.com/a')
    eq(ed.leaf('Numbered items')['text'], r['text'], 'the text stays')
    link = "[...document.querySelectorAll('#editor li a')].map((a) => [a.textContent, a.getAttribute('href')])"
    eq(ed.js(link), [['Numbered', 'https://example.com/a']])
    ed.press('Mod+z')
    eq(ed.js(link), [], 'one undo step')
    ed.select(r['start'], r['start'] + 8)
    paste(ed, text='not a link')
    assert ed.leaf('not a link items')


@test
def blank_paragraph_between_pasted_tables_stays(ed):
    ed.open()
    n = len(ed.leaves())
    end_paragraph(ed)
    paste(ed, '<table><tr><td>t1</td></tr></table><p><br></p><table><tr><td>t2</td></tr></table>')
    eq(ed.leaves()[n:], [[0, 't1', 3], [0, '', 0], [0, 't2', 3], [0, '', 0]])


@test
def line_break_in_a_cell_keeps_the_text_copy_a_grid(ed):
    ed.open()
    ed.caret('Role', None)
    ed.press('Shift+Enter')
    ed.type('x')
    a, b = ed.leaf('Name'), ed.leaf('Notes')
    ed.select(a['start'], b['start'] + b['len'])
    eq(ed.js(COPY)['text'], 'Name\tRole x\tNotes')


@test
def paste_table_into_empty_paragraph(ed):
    ed.open()
    tables = ed.js("document.querySelectorAll('#editor table').length")
    end_paragraph(ed)
    paste(ed, '<table><tr><td>x1</td><td>y1</td></tr><tr><td>x2</td><td><b>y2</b></td></tr></table>', 'x1\ty1')
    eq(ed.js("document.querySelectorAll('#editor table').length"), tables + 1)
    last = ed.js("document.querySelectorAll('#editor table')[%d].innerText" % tables)
    for cell in ['x1', 'y1', 'x2', 'y2']:
        assert cell in last
    eq(ed.leaves()[-1][:2], [0, ''], 'an empty paragraph stays after the table')
    eq(ed.sel()['head'], ed.js('(() => { const l = tpw.view.leaves; return l[l.length - 1].start; })()'), 'the caret ends below the table')


@test
def copy_writes_semantic_html_and_text(ed):
    ed.open()
    a = ed.leaf('Lists')
    b = ed.leaf('Backspace at the start')
    ed.select(a['start'], b['start'] + b['len'])
    data = ed.js(COPY)
    for frag in ['<h2>Lists</h2>', '<ul><li>Bullets group into one list</li>', '<ol><li>Numbered items count themselves</li>']:
        assert frag in data['html'], f'{frag} not in {data["html"]}'
    eq(data['text'].split('\n'), ['Lists', '- Bullets group into one list', '- Enter continues the list, Enter on an empty item leaves it',
                                  '1. Numbered items count themselves', '2. Backspace at the start of an item lifts it out'])
    # Paste it back into the document: the same blocks come back.
    end_paragraph(ed)
    paste(ed, data['html'], data['text'])
    tail = [(k, t) for k, t, _ in ed.leaves()[-5:]]
    eq(tail, [(2, 'Lists'), (9, 'Bullets group into one list'), (9, 'Enter continues the list, Enter on an empty item leaves it'),
              (10, 'Numbered items count themselves'), (10, 'Backspace at the start of an item lifts it out')])


@test
def copy_all_carries_marks_quote_code_and_table(ed):
    ed.open()
    ed.js('tpw.view.focus()')
    ed.press('Mod+a')
    html = ed.js(COPY)['html']
    for frag in ['<h1>Treapwriter DOM view</h1>', '<strong>bold</strong>', '<em>italic</em>', '<u>underlined</u>', '<code>code</code>',
                 '<blockquote><p>A quote line.', '<table', '<td', 'Name', '<pre><code>const greet']:
        assert frag in html, f'{frag} missing'
    assert '<script' not in html and 'class="tpw' not in html


@test
def image_file_paste_becomes_image_block(ed):
    ed.open()
    end_paragraph(ed)
    images = ed.js("document.querySelectorAll('#editor img').length")
    ed.js("""(a) => {
      const dt = (%s)(a);
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'b64': PIXEL, 'name': 'pixel.png'})
    ed.page.wait_for_function("document.querySelectorAll('#editor img').length > %d" % images, timeout=5000)
    src = ed.js("[...document.querySelectorAll('#editor img')].pop().getAttribute('src')")
    assert src.startswith('data:image/png;base64,'), src
    assert any(t == f'![pixel](data:image/png;base64,{PIXEL})' for t in ed.texts())


@test
def oversized_image_is_refused_and_reported(ed):
    ed.open()
    end_paragraph(ed)
    n = len(ed.leaves())
    ed.js("""(a) => {
      window.__rejected = null;
      document.getElementById('editor').addEventListener('tpw-paste-rejected', (e) => { window.__rejected = e.detail; });
      const dt = (%s)(a);
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'size': 6 * 1024 * 1024, 'name': 'huge.png'})
    ed.page.wait_for_function('window.__rejected !== null', timeout=5000)
    detail = ed.js('window.__rejected')
    eq(detail['rejected'][0]['reason'], 'size')
    eq(detail['maxBytes'], 5 * 1024 * 1024)
    eq(len(ed.leaves()), n, 'nothing was inserted')


@test
def pictures_that_word_left_on_its_own_disk_are_reported(ed):
    ed.open()
    end_paragraph(ed)
    ed.js("""() => {
      const paste = (html) => {
        const dt = new DataTransfer();
        dt.setData('text/html', html);
        document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      };
      window.__rejected = [];
      document.getElementById('editor').addEventListener('tpw-paste-rejected', (e) => { window.__rejected.push(e.detail.rejected); });
      paste('<p>no picture</p>');
      const img = (n) => `<img width=60 height=60 src="file:///C:/Temp/clip_image00${n}.png">`;
      paste(`<p class=MsoNormal>Beside ${img(1)}the text${img(2)}</p>`);
    }""")
    assert any('Beside' in t for t in ed.texts())
    eq(ed.js('window.__rejected'), [[{'name': 'Images in the pasted text (2)', 'reason': 'read'}]])
    assert ed.js("[...document.querySelectorAll('.tpw-toast')].some((e) => !e.hidden && e.textContent === 'Images in the pasted text (2) could not be read.')")


@test
def dropped_image_file_lands_where_dropped(ed):
    ed.open()
    ed.js("""(a) => {
      const dt = (%s)(a);
      const li = [...document.querySelectorAll('#editor li')].find((e) => e.textContent.startsWith('Numbered'));
      const r = li.getBoundingClientRect();
      const x = r.right - 2, y = r.top + r.height / 2;
      const ed = document.getElementById('editor');
      ed.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      ed.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'b64': PIXEL, 'name': 'dropped.png'})
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text.startsWith('![dropped]'))", timeout=5000)
    texts = ed.texts()
    i = texts.index('Numbered items count themselves')
    assert texts[i + 1].startswith('![dropped](data:image/png;base64,'), texts[i + 1]


@test
def pasted_html_is_sanitised(ed):
    ed.open()
    end_paragraph(ed)
    ed.js('window.__x = 0')
    paste(ed, '<p onclick="window.__x=3">a<img src=x onerror="window.__x=1">b <a href="javascript:window.__x=2">bad</a>'
              '<script>window.__x=4</script><span style="color:red;background:url(javascript:x)">c</span></p>'
              f'<img src="data:image/png;base64,{PIXEL}" alt="ok"><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">'
              '<iframe src="https://evil.example"></iframe>', 'ab bad c')
    ed.page.wait_for_timeout(100)
    eq(ed.js('window.__x'), 0)
    html = ed.html()
    for bad in ['onerror', 'onclick', 'javascript:', '<script', 'iframe', 'PHN2Zz48']:
        assert bad not in html, f'{bad} reached the DOM'
    texts = ed.texts()
    assert 'ab badc' in texts, texts
    assert f'![ok](data:image/png;base64,{PIXEL})' in texts



@test
def large_paste_is_fast(ed):
    """2000 blocks from a Docs-like page, headings every third line (the
    case where kinds cannot share one range call). Returns the timings."""
    ed.open()
    end_paragraph(ed)
    ms = ed.js("""() => {
      let html = '';
      for (let i = 0; i < 2000; i++) {
        html += i % 3 ? `<p>Line ${i} with <b>bold</b> and <a href="https://x.example/${i}">a link</a></p>` : `<h2>Heading ${i}</h2>`;
      }
      const dt = new DataTransfer();
      dt.setData('text/html', html);
      const t0 = performance.now();
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return performance.now() - t0;
    }""")
    texts = ed.texts()
    assert 'Line 1999 with bold and a link' in texts
    assert ms < 2000, f'paste took {ms:.0f} ms'
    return {'paste_2000_blocks_ms': round(ms)}


@test
def what_another_page_copied_pastes_with_its_formats(ed):
    """Both ends through the system clipboard, by the keys."""
    ed.open()
    other = ed.page.context.new_page()
    other.set_content('<h2>Head</h2><p>Plain <b>bold</b> <a href="https://a.example/x">link</a></p><ul><li>one<ul><li>two</li></ul></li></ul>'
                      '<table><tr><td>a</td><td>b</td></tr></table>')
    other.keyboard.press(f'{MOD}+a')
    other.keyboard.press(f'{MOD}+c')
    other.wait_for_timeout(100)
    other.close()
    ed.page.bring_to_front()
    end_paragraph(ed)
    n = len(ed.leaves()) - 1
    ed.press('Mod+v')
    ed.page.wait_for_function("tpw.editor.textContent(0, tpw.editor.len()).includes('Head')", timeout=5000)
    eq(ed.leaves()[n:][:6], [[2, 'Head', 0], [0, 'Plain bold link', 0], [9, 'one', 0], [9, 'two', 0], [0, 'a', 3], [0, 'b', 3]])
    html = ed.html()
    assert '<strong>bold</strong>' in html and 'href="https://a.example/x"' in html


RUNS = """(i) => {
  const [b] = tpw.editor.blocks(i, i + 1);
  let at = 0;
  return b.spans.map(([len, , marks, attrs]) => [b.text.slice(at, (at += len)), marks, attrs ?? {}]).filter(([t]) => t);
}"""


def runs(ed, text):
    """[text, marks, attributes] for each run of the leaf that starts with `text`."""
    return ed.js(RUNS, ed.leaf(text)['idx'])


def block_attrs(ed, text):
    return ed.js('(i) => tpw.editor.blocks(i, i + 1)[0].attrs', ed.leaf(text)['idx'])


def pasted_at_end(ed, html, text='fallback', more=None):
    """[kind, text] of what a paste into a new last line adds."""
    ed.open()
    end_paragraph(ed)
    n = len(ed.leaves()) - 1
    ed.js("""(a) => {
      const dt = new DataTransfer();
      for (const [type, data] of Object.entries(a)) dt.setData(type, data);
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""", {'text/html': html, 'text/plain': text, **(more or {})})
    return [[k, t] for k, t, _ in ed.leaves()[n:]]


@test
def formatting_that_excel_and_apple_programs_keep_in_a_stylesheet_is_pasted(ed):
    pasted_at_end(ed, """<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><style><!--
      td {color:black; font-weight:400; text-align:general;}
      .xl65 {font-weight:700; text-align:center; background:#FFE699;}
      .xl66 {mso-number-format:"0\\.00"; color:red;}
      --></style></head><body><table><!--StartFragment--><tr><td class=xl65>Cost</td></tr><tr><td class=xl66 align=right>12.50</td></tr></table></body></html>""")
    eq(runs(ed, 'Cost'), [['Cost', 1, {}]], 'the bold of the header is in a class')
    if ed.backend == 'wasm':  # a mock cell is a line of text
        eq(block_attrs(ed, 'Cost').get('align'), 'center')
    eq(runs(ed, '12.50'), [['12.50', 0, {'color': 'red'}]])
    pasted_at_end(ed, """<html><head><meta name="Generator" content="Cocoa HTML Writer"><style type="text/css">
      p.p1 {margin: 0.0px; text-align: center; font: 24.0px 'Helvetica Neue'; color: #ff2600}
      span.s1 {text-decoration: underline}
      </style></head><body><p class="p1">Pages <span class="s1">title</span><span class="Apple-converted-space">&nbsp;</span>one<span class="Apple-tab-span">\t</span>two</p></body></html>""")
    eq([[t, m] for t, m, _ in runs(ed, 'Pages title')], [['Pages ', 0], ['title', 4], [' one\ttwo', 0]])
    eq(block_attrs(ed, 'Pages title').get('align'), 'center')


@test
def word_text_keeps_its_tabs_and_spaces_and_the_styles_its_author_made(ed):
    got = pasted_at_end(ed, """<html xmlns:w="urn:schemas-microsoft-com:office:word"><head><style><!--
      p.MsoNormal {color:navy; margin-bottom:8.0pt;} p.Warning, li.Warning {mso-style-name:Warning; color:#C00000; font-weight:bold;}
      --></style></head><body><!--StartFragment-->
      <p class=MsoNormal>Name:<span style='mso-tab-count:2'>&nbsp;&nbsp;&nbsp; </span>Ann.<span style='mso-spacerun:yes'>&nbsp; </span>Right.<span
      class=MsoCommentReference><a class=msocomanchor id="_anchor_1" href="#_msocom_1">[A1]</a><span style='mso-special-character:comment'>&nbsp;</span></span><o:p></o:p></p>
      <p class=Warning>Careful<o:p></o:p></p>
      <div style='mso-element:comment-list'><hr class=msocomoff><div style='mso-element:comment'><p class=MsoCommentText>Is she?<o:p></o:p></p></div></div>
      <!--EndFragment--></body></html>""")
    eq(got, [[0, 'Name:\t\tAnn.  Right.'], [0, 'Careful']], 'and leaves the comments out')
    eq(runs(ed, 'Name:'), [['Name:\t\tAnn.  Right.', 0, {}]], "nothing of Word's own styles")
    eq(runs(ed, 'Careful'), [['Careful', 1, {'color': '#c00000'}]])


@test
def word_for_the_web_pastes_headings_and_list_levels(ed):
    eop = '<span class="EOP SCXW1" data-ccp-props="{}">&nbsp;</span>'
    item = lambda level, text: f'<div class="ListContainerWrapper"><ul role="list"><li data-aria-level="{level}" role="listitem" class="OutlineElement"><p class="Paragraph"><span class="TextRun">{text}</span>{eop}</p></li></ul></div>'
    got = pasted_at_end(ed, f'<div class="OutlineElement"><p class="Paragraph" role="heading" aria-level="2"><span class="TextRun">Plan</span>{eop}</p></div>'
                        f'<div class="OutlineElement"><p class="Paragraph"><span class="TextRun">Text</span>{eop}</p></div>' + item(1, 'one') + item(2, 'two'))
    eq(got, [[2, 'Plan'], [0, 'Text'], [9, 'one'], [9, 'two']])
    eq(block_attrs(ed, 'two').get('indent'), '1')


@test
def a_google_docs_checklist_brings_no_pictures_of_its_boxes(ed):
    box = lambda name: f'<img src="data:image/png;base64,{PIXEL}" width="17.6px" height="17.6px" alt="{name}" aria-roledescription="checkbox" style="margin-right:3px;" />'
    item = lambda on, text: f'<li dir="ltr" style="list-style-type:none" role="checkbox" aria-checked="{on}" aria-level="1">{box("checked" if on == "true" else "unchecked")}<p dir="ltr" style="display:inline-block" role="presentation"><span>{text}</span></p></li>'
    got = pasted_at_end(ed, f'<b style="font-weight:normal;" id="docs-internal-guid-1"><ul>{item("false", "milk")}{item("true", "eggs")}</ul></b>')
    eq(got, [[14, 'milk'], [14, 'eggs']])
    eq([block_attrs(ed, t).get('checked') for t in ('milk', 'eggs')], ['false', 'true'])


@test
def a_pasted_table_has_no_narrow_columns_and_no_blank_lines_after_it(ed):
    got = pasted_at_end(ed, '<b style="font-weight:normal;" id="docs-internal-guid-1"><div dir="ltr"><table><tbody><tr><td><p>left</p></td><td><p>right</p></td></tr></tbody></table></div><br /><br /></b>')
    # The one line after the table is the one the caret was in.
    eq(got, [[0, 'left'], [0, 'right'], [0, '']])
    pasted_at_end(ed, '<table width="100%"><tr><td width="50%"><p>left</p></td><td width="50%"><p>right</p></td></tr></table>')
    widths = ed.js("[...document.querySelectorAll('#editor table')].at(-1).getBoundingClientRect().width")
    assert widths > 200, f'half of the page is not 50 pixels: {widths}'


# What Chrome writes on the outermost elements of a copy.
CHROME = 'font-family: Lato, sans-serif; font-size: 15px; font-weight: 400; orphans: 2; -webkit-text-stroke-width: 0px; text-decoration-thickness: initial;'


@test
def text_from_a_web_page_leaves_the_colours_of_the_page_behind(ed):
    page = f'color: rgb(29, 28, 29); {CHROME} background-color: rgb(248, 248, 248);'
    got = pasted_at_end(ed, f"""<meta charset='utf-8'><span style="{page} display: inline !important;">Slack says<span> </span></span><b style="{page}font-weight: 700;">now</b><span style="{page}">: run<span> </span></span><code style="{page.replace('29, 28, 29', '192, 19, 67')}">make</code><span style="{page}"><span> </span>or<span> </span><span style="color: rgb(200, 0, 0); background-color: rgb(255, 255, 0);">stop</span><span> </span><a href="https://example.com/" style="color: rgb(51, 102, 204);">here</a></span><ul data-stringify-type="unordered-list" data-indent="0" style="{page}"><li data-stringify-indent="0">first</li></ul><ul data-stringify-type="unordered-list" data-indent="1"><li data-stringify-indent="1">under it</li></ul>""")
    eq(got, [[0, 'Slack says now: run make or stop here'], [9, 'first'], [9, 'under it']])
    eq(runs(ed, 'Slack says'), [
        ['Slack says ', 0, {}], ['now', 1, {}], [': run ', 0, {}], ['make', 8, {}], [' or ', 0, {}],
        ['stop', 0, {'color': 'rgb(200,0,0)', 'highlight': 'rgb(255,255,0)'}], [' ', 0, {}], ['here', 0, {'link': 'https://example.com/'}],
    ])
    eq(block_attrs(ed, 'under it').get('indent'), '1', 'Slack writes each level as a list of its own')


VSCODE = """<meta charset='utf-8'><div style="color: #cccccc;background-color: #1f1f1f;font-family: Menlo, Monaco, 'Courier New', monospace;font-weight: normal;font-size: 12px;line-height: 18px;white-space: pre;">%s</div>"""


@test
def code_from_vs_code_is_a_code_block(ed):
    lines = '<div><span style="color: #569cd6;">function</span><span style="color: #cccccc;"> f() {</span></div><div><span style="color: #cccccc;">  </span><span style="color: #c586c0;">return</span></div><br><div><span style="color: #cccccc;">}</span></div>'
    got = pasted_at_end(ed, VSCODE % lines, 'function f() {\n  return\n\n}', {'vscode-editor-data': '{"version":1,"mode":"typescriptreact"}'})
    eq(got, [[8, 'function f() {'], [8, '  return'], [8, ''], [8, '}']])
    eq(runs(ed, 'function f'), [['function f() {', 0, {}]], 'without the colours of its theme')
    eq(block_attrs(ed, 'function f').get('lang'), 'tsx')
    got = pasted_at_end(ed, VSCODE % '<div><span style="color: #dcdcaa;">parseInt</span></div>', 'parseInt')
    eq(got, [[0, 'parseInt']], 'one line of it is text')
    eq(runs(ed, 'parseInt'), [['parseInt', 0, {}]])


@test
def lines_of_code_pasted_in_a_sentence_stay_together(ed):
    ed.open()
    before = ed.texts()
    ed.caret('Type anywhere', 5)
    n = next(i for i, t in enumerate(before) if t.startswith('Type anywhere'))
    paste(ed, '<pre><code>a = 1\nb = 2</code></pre>', 'a = 1\nb = 2')
    eq([[k, t] for k, t, _ in ed.leaves()[n:n + 3]], [[0, 'Type '], [8, 'a = 1'], [8, 'b = 2']])
    eq(ed.texts()[n + 3], before[n][5:])
    ed.press('Mod+z')
    eq(ed.texts(), before)


@test
def a_picture_copied_in_word_is_pasted_from_the_file_beside_it(ed):
    ed.open()
    end_paragraph(ed)
    ed.js("""(b64) => {
      const dt = new DataTransfer();
      dt.setData('text/html', '<html xmlns:w="urn:schemas-microsoft-com:office:word"><body><p class=MsoNormal><img width=133 src="file:///C:/Temp/clip_image001.png"><o:p></o:p></p></body></html>');
      dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' }));
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""", PIXEL)
    ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text.startsWith('![image](data:image/png'))")


@test
def words_pasted_over_a_whole_line_keep_its_bullet_or_heading(ed):
    ed.open()
    leaves = ed.leaves()
    word = '<html xmlns:w="urn:schemas-microsoft-com:office:word"><body><p class=MsoNormal>new words<o:p></o:p></p></body></html>'
    for start, kind in [('Bullets group', 9), ('Lists', 2)]:
        n = next(i for i, (_, t, _) in enumerate(leaves) if t.startswith(start))
        for html in (word, '<meta charset="utf-8"><p>new words</p>', '<meta charset="utf-8"><span>new words</span>'):
            ed.js("""(n) => { const l = tpw.view.leaves[n]; tpw.view.setSelection(l.start, l.start + l.len); tpw.view.root.focus(); }""", n)
            paste(ed, html, 'new words')
            eq([list(x[:2]) for x in ed.leaves()], [[k, 'new words' if i == n else t] for i, (k, t, _) in enumerate(leaves)], (start, html))
            eq(ed.leaves()[n][0], kind)
            ed.press('Mod+z')
            eq(ed.leaves(), leaves)


@test
def paragraphs_pasted_into_an_empty_bullet_heading_or_quote_leave_the_first_in_it(ed):
    ed.open()
    leaves = ed.leaves()
    word = '<html xmlns:w="urn:schemas-microsoft-com:office:word"><body><p class=MsoNormal>one<o:p></o:p></p><p class=MsoNormal>two<o:p></o:p></p></body></html>'
    for start, kind in [('Bullets group', 9), ('Lists', 2), ('A quote line', 7)]:
        n = next(i for i, (_, t, _) in enumerate(leaves) if t.startswith(start))
        for html in (word, '<meta charset="utf-8"><p>one</p><p>two</p>'):
            ed.js("""(n) => { const l = tpw.view.leaves[n]; tpw.view.setSelection(l.start, l.start + l.len); tpw.view.root.focus(); }""", n)
            ed.press('Delete')
            eq(ed.leaves()[n][:2], [kind, ''])
            paste(ed, html, 'one\ntwo')
            eq([x[:2] for x in ed.leaves()], [x[:2] for x in leaves[:n]] + [[kind, 'one'], [0, 'two']] + [x[:2] for x in leaves[n + 1:]], (start, html))
            ed.press('Mod+z')
            ed.press('Mod+z')
            eq(ed.texts(), [t for _, t, _ in leaves])


if __name__ == '__main__':
    run()
