"""Copy and paste on the DOM view through real ClipboardEvent, DragEvent and
DataTransfer objects: Word and Google Docs HTML, plain-text paste, code
blocks, table cells, tables, images and the one-undo-step rule."""
from harness import test, eq, run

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
    attrs = ed.js("(i) => wg.editor.blocks(i, i + 1)[0].attrs", ed.leaf('Nested point')['idx'])
    eq(attrs.get('indent'), '1', 'Word list level 2 is indent 1')
    for cell in ['Region', 'Total', 'North', '42']:
        assert cell in texts, f'table cell {cell} missing'
    html = ed.html()
    for junk in ['Mso', 'mso-', 'o:p', '_Toc', 'file:']:
        assert junk not in html, f'{junk} leaked into the editor DOM'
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
      { key: 'V', code: 'KeyV', metaKey: true, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))""")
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
        { key: 'V', code: 'KeyV', metaKey: true, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    }""")
    ed.page.wait_for_function("wg.view.leaves.some((r) => r.text === 'two')", timeout=3000)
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


@test
def paste_into_table_cell_is_inline_only(ed):
    ed.open()
    n = len(ed.leaves())
    ed.caret('Role', None)
    paste(ed, '<h1>T</h1><ul><li>a</li></ul><table><tr><td>c1</td><td>c2</td></tr></table>', 'T\na')
    eq(len(ed.leaves()), n, 'no block was added')
    eq(ed.leaf('Role')['text'], 'RoleT\u2028a\u2028c1\tc2')
    eq(ed.js("document.querySelectorAll('#editor td h1, #editor td ul, #editor td table').length"), 0)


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
    eq(ed.sel()['head'], ed.js('(() => { const l = wg.view.leaves; return l[l.length - 1].start; })()'), 'the caret ends below the table')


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
    ed.js('wg.view.focus()')
    ed.press('Mod+a')
    html = ed.js(COPY)['html']
    for frag in ['<h1>Wordgard DOM view</h1>', '<strong>bold</strong>', '<em>italic</em>', '<u>underlined</u>', '<code>code</code>',
                 '<blockquote><p>A quote line.', '<table', '<td', 'Name', '<pre><code>const greet']:
        assert frag in html, f'{frag} missing'
    assert '<script' not in html and 'class="wg' not in html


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
      document.getElementById('editor').addEventListener('wg-paste-rejected', (e) => { window.__rejected = e.detail; });
      const dt = (%s)(a);
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""" % MAKE_FILE, {'size': 6 * 1024 * 1024, 'name': 'huge.png'})
    ed.page.wait_for_function('window.__rejected !== null', timeout=5000)
    detail = ed.js('window.__rejected')
    eq(detail['rejected'][0]['reason'], 'size')
    eq(detail['maxBytes'], 5 * 1024 * 1024)
    eq(len(ed.leaves()), n, 'nothing was inserted')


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
    ed.page.wait_for_function("wg.view.leaves.some((r) => r.text.startsWith('![dropped]'))", timeout=5000)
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


if __name__ == '__main__':
    run()
