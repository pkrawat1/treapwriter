"""Printing and saving as PDF: the whole document is on paper, once, whatever
the editor is in, nothing of the editor itself is, pages break where a reader
would have them, and the page is as it was afterwards. page.pdf() tells the
page beforeprint and afterprint, as the browser's own print does."""
import base64
import http.server
import re
import threading
import time

from harness import BASE, FIREFOX, eq, run, test
from pdf import page_texts
from test_export import wait_frames

A4 = 794
WORDS = 'lorem ipsum dolor sit amet '


def paper(ed):
    return page_texts(ed.page.pdf(format='A4'))


def numbers(pages, what='para'):
    return [int(n) for n in re.findall(rf'{what}\s+(\d+)\s+end', '\n'.join(pages))]


def paras(n, text=''):
    return ''.join(f'<p>para {i} end {text}</p>' for i in range(n))


def embed(ed, doc, css='', prepare='', options='{}'):
    ed.page.goto(f'{BASE}/e2e/embed.html')
    ed.page.wait_for_function('window.treapwriter')
    if css:
        ed.page.add_style_tag(content=css)
    ed.js("""async ([doc, prepare, options, backend]) => {
      const parent = (prepare && eval(prepare)) || document.getElementById('host');
      window.ed = await treapwriter.createEditor({ parent, backend, doc, ...eval(`(${options})`) });
    }""", [doc, prepare, options, ed.backend])


def on_paper(ed, look):
    """What `look` finds with the page laid out as on a sheet of A4."""
    ed.page.set_viewport_size({'width': A4 - 152, 'height': 900})
    ed.page.emulate_media(media='print')
    got = ed.js(look)
    ed.page.emulate_media(media='screen')
    return got


FILL = """(n) => {
  const e = tpw.editor;
  e.applyEdit(e.len(), e.len(), '\\n' + Array.from({ length: n }, (_, i) => `para ${i} end`).join('\\n'), 1, 0, 0);
  tpw.view._sync();
}"""

# `text` names the line to look at, else it is the first in the window.
PLACE = """(text) => {
  const v = tpw.view, t = v.scroller.getBoundingClientRect().top;
  const l = v.leaves.find((x) => (text ? x.text === text : x.el.getBoundingClientRect().bottom > t + 1));
  return { text: l?.text, y: l?.el.getBoundingClientRect().top - t, sel: v.getSelection(), focus: document.activeElement === v.root,
    above: v.virtualizeAbove, windowed: v.rows.length < 1000, marks: document.querySelectorAll('[data-tpw-print]').length };
}"""


@test
def a_long_document_is_on_paper_once_and_the_page_is_as_it_was(ed):
    ed.open()
    ed.js(FILL, 4900)
    for where in (0.5, 1):
        ed.js('(k) => { const s = tpw.view.scroller; s.scrollTop = s.scrollHeight * k; }', where)
        wait_frames(ed)
        ed.js("""() => {
          const v = tpw.view, t = v.scroller.getBoundingClientRect().top;
          v.focus();
          v.setSelection(v.leaves.find((l) => l.el.getBoundingClientRect().top > t + 100).start + 3);
        }""")
        wait_frames(ed)
        before = ed.js(PLACE, '')
        assert before['windowed'] and before['focus'], before
        eq(numbers(paper(ed)), list(range(4900)))
        wait_frames(ed)
        after = ed.js(PLACE, before['text'])
        assert abs(after.pop('y') - before.pop('y')) <= 1, (before, after)
        eq(after, before)
        text = ed.js('tpw.editor.text ? tpw.editor.text() : null')
        ed.type('Z')
        ed.page.wait_for_function("tpw.view.leaves.some((l) => /^parZa \\d+ end$/.test(l.text))")
        ed.press('Mod+z')
        ed.page.wait_for_function("!tpw.view.leaves.some((l) => l.text.includes('Z'))")
        eq(ed.js('tpw.editor.text ? tpw.editor.text() : null'), text)


# The mock takes minutes to read a table that long.
@test(backends=['wasm'])
def the_longest_table_is_printed_whole_with_its_header_on_every_page(ed):
    rows = ''.join(f'<tr><td>r{i}.</td>' + '<td>x</td>' * 7 + '</tr>' for i in range(1999))
    embed(ed, '<table><thead><tr><th>Heading</th>' + '<th>h</th>' * 7 + f'</tr></thead><tbody>{rows}</tbody></table>' + paras(200))
    pages = paper(ed)
    eq([int(n) for n in re.findall(r'\br(\d+)\.', '\n'.join(pages))], list(range(1999)))
    eq(numbers(pages), list(range(200)))
    if not FIREFOX:
        eq([i for i, p in enumerate(pages) if re.search(r'\br\d+\.', p) and 'Heading' not in p], [])


@test
def a_change_made_while_printing_is_on_paper_too(ed):
    embed(ed, paras(300))
    ed.js("""() => addEventListener('beforeprint', () => {
      ed.editor.applyEdit(0, 0, Array.from({ length: 2500 }, (_, i) => `added ${i} end`).join('\\n') + '\\n', 2, 0, 0);
      ed.view._sync();
    }, { once: true })""")
    pages = paper(ed)
    eq(numbers(pages, 'added'), list(range(2500)))
    eq(numbers(pages), list(range(300)))
    assert ed.js('ed.view.rows.length') < 1000


# The File menu and createEditor both prepare a page for print.
TWICE = """() => {
  const button = document.createElement('button'), input = document.createElement('input');
  input.type = 'file';
  document.body.append(button, input);
  window.files = treapwriter.attachExport(() => ed.view, button, input);
}"""


@test
def an_editor_with_a_file_menu_is_prepared_once(ed):
    embed(ed, paras(3000))
    ed.js(TWICE)
    state = "[document.querySelectorAll('.tpw-print-notice').length, ed.view.rows.length < 1000, ed.view.virtualizeAbove]"
    for lines, printing in ((0, [0, False]), (50_000, [1, True])):
        ed.js("(n) => { ed.editor.applyEdit(0, 0, 'more\\n'.repeat(n), 1, 0, 0); ed.view._sync(); }", lines)
        ed.js("dispatchEvent(new Event('beforeprint'))")
        eq(ed.js(state)[:2], printing)
        ed.js("dispatchEvent(new Event('afterprint'))")
        eq(ed.js(state), [0, True, 2000])


BOXES = {
    'hidden': ('#host { overflow: hidden }', ''),
    'scrolls': ('#host { overflow: auto }', ''),
    'app': ('html, body { height: 100%; margin: 0; overflow: hidden } body { display: flex; flex-direction: column } #host { flex: 1; min-height: 0; height: auto }', ''),
    'fixed': ('#host { position: fixed; inset: 20px; height: auto }', ''),
    'centred': ('#host { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%); max-height: 80vh; overflow: hidden }', ''),
    'contained': ('#host { contain: strict }', ''),
    'in a line': ('#host { display: inline-block; height: auto; width: 400px }', ''),
    'dialog': ('dialog { width: 600px; height: 400px }', "(() => { const d = document.createElement('dialog'); document.body.append(d); d.showModal(); return d; })()"),
    'shadow': ('', """(() => {
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<link rel="stylesheet" href="/treapwriter.css"><div style="height: 400px; overflow: hidden"></div>';
      return root.lastChild;
    })()"""),
    'slot': ('', """(() => {
      const host = document.getElementById('host');
      host.attachShadow({ mode: 'open' }).innerHTML = '<div style="height: 400px; overflow: hidden"><slot></slot></div>';
      return host.appendChild(document.createElement('div'));
    })()"""),
}


@test
def what_the_editor_is_in_cuts_nothing_off(ed):
    wrong = {}
    for name, (css, prepare) in BOXES.items():
        embed(ed, paras(100), css, prepare)
        got = numbers(paper(ed))
        if got != list(range(100)):
            wrong[name] = len(got)
        eq(ed.js("""[document.querySelectorAll('[data-tpw-print]').length, document.adoptedStyleSheets.some((s) => s.cssRules[0]?.cssText.includes('data-tpw-print'))]"""), [0, False], name)
    eq(wrong, {})


@test
def the_page_after_the_editor_is_printed_after_it(ed):
    embed(ed, paras(100), prepare="document.body.insertAdjacentHTML('beforeend', '<p>HOST AFTER</p>')")
    pages = paper(ed)
    eq([i for i, p in enumerate(pages) if 'HOST AFTER' in p], [len(pages) - 1])
    embed(ed, paras(300), '#host { height: 300px; overflow: auto } .tpw-editor { height: auto !important }')
    ed.js("document.getElementById('host').scrollTop = 2000")
    paper(ed)
    eq(ed.js("document.getElementById('host').scrollTop"), 2000)


@test
def what_is_selected_does_not_show_on_paper(ed):
    ed.open()
    td = ed.page.locator('#editor td')
    a, b = td.nth(0).bounding_box(), td.nth(4).bounding_box()
    mouse = ed.page.mouse
    mouse.move(a['x'] + 10, a['y'] + 10)
    mouse.down()
    mouse.move(b['x'] + 30, b['y'] + 10, steps=5)
    mouse.up()
    eq(ed.js("document.querySelectorAll('#editor .tpw-cell-selected').length"), 4)
    eq(on_paper(ed, "getComputedStyle(document.querySelector('#editor .tpw-cell-selected')).boxShadow"), 'none')
    ed.page.set_viewport_size({'width': 1200, 'height': 900})
    ed.page.locator('#editor img').click()
    ed.page.wait_for_selector('#editor .tpw-atom-selected')
    eq(on_paper(ed, "getComputedStyle(document.querySelector('#editor .tpw-atom-selected')).outlineStyle"), 'none')


@test
def a_locked_document_prints_no_focus_ring(ed):
    embed(ed, paras(3), options='{ readOnly: true }')
    ed.press('Tab')
    ed.js("ed.view.root.focus({ focusVisible: true })")
    look = "getComputedStyle(ed.view.root).outlineStyle"
    eq(ed.js(look), 'solid')
    eq(on_paper(ed, look), 'none')


@test
def suggestions_show_their_bars_and_not_which_one_the_caret_is_in(ed):
    ed.open()
    ed.js("tpw.view.focus(); tpw.view.setMode('suggest')")
    ed.caret('This page', 4)
    ed.type(' new')
    ed.page.wait_for_selector('#editor ins.tpw-sug-ins')
    ed.caret('Bullets', 7)
    ed.press('Enter')
    ed.type('item')
    r = ed.leaf('Type any')
    ed.select(r['start'], r['start'] + 4)
    ed.press('Mod+b')
    ed.page.wait_for_selector('#editor span.tpw-sug-format')
    ed.select(r['start'] + 2, r['start'] + 2)
    ed.page.wait_for_selector('#editor span.tpw-sug-format.tpw-sug-active')
    active = "getComputedStyle(document.querySelector('#editor span.tpw-sug-format')).backgroundColor"
    assert ed.js(active) != 'rgba(0, 0, 0, 0)'
    eq(on_paper(ed, active), 'rgba(0, 0, 0, 0)')
    # The browser draws nothing left of the text's own box.
    bars = on_paper(ed, """[...document.querySelectorAll('#editor .tpw-sug-block')].map((e) =>
      e.getBoundingClientRect().left + parseFloat(getComputedStyle(e, '::after').left))""")
    assert bars and min(bars) > -0.1, bars


def wide(columns):
    return '<table>' + ('<tr>' + ''.join(f'<td>value{i}</td>' for i in range(columns)) + '</tr>') * 2 + '</table>'


@test
def nothing_runs_off_the_right_of_the_paper(ed):
    formula = '$$' + '+'.join(f'\\frac{{a_{i}}}{{b_{i}}}' for i in range(40)) + '$$'
    look = """(() => {
      const paper = document.documentElement.clientWidth;
      const right = (n) => { const r = document.createRange(); r.selectNodeContents(n); return r.getBoundingClientRect().right; };
      return Math.max(...[...ed.view.root.querySelectorAll('td, p, pre, .tpw-math, .tpw-math *')].map(right)) - paper;
    })()"""
    for name, doc in {'formula': f'<p>{formula}</p>', 'code': f'<pre>{"call(argument) + " * 30}</pre>', 'word': f'<p>{"W" * 300}</p>',
                      '20 columns': wide(20), '40 columns': wide(40), '63 columns': wide(63)}.items():
        embed(ed, doc, 'body { margin: 0 }')
        over = on_paper(ed, look)
        assert over <= 1, (name, over)


@test
def a_table_leaves_no_room_for_its_toolbar(ed):
    embed(ed, '<p>above</p><table><tr><td>a</td></tr></table>')
    gap = "document.querySelector('#host table').getBoundingClientRect().top - document.querySelector('#host .tpw-dom > p').getBoundingClientRect().bottom"
    assert ed.js(gap) > 30
    assert on_paper(ed, gap) <= 16


@test(backends=['wasm'])
def rows_under_one_merged_cell_go_on_on_the_next_page(ed):
    rows = ''.join(('<tr><td rowspan="60">merged</td>' if i == 0 else '<tr>') + f'<td>row {i} end</td><td>{WORDS * 3}</td></tr>' for i in range(60))
    embed(ed, paras(3) + f'<table>{rows}</table>')
    pages = paper(ed)
    eq(numbers(pages, 'row'), list(range(60)))
    assert 'row 5 end' in pages[0], 'the table starts below the text'


@test
def a_heading_is_on_the_page_of_what_it_is_about(ed):
    if FIREFOX:
        return 'Firefox has no break-after: avoid'
    split = 0
    for n in range(26, 36):
        embed(ed, paras(n) + f'<h2>HEADING</h2><h3>SUB</h3><p>Body {WORDS * 12}</p>')
        pages = paper(ed)
        at = [next(i for i, p in enumerate(pages) if w in p) for w in ('HEADING', 'SUB', 'Body')]
        eq(len(set(at)), 1, (n, at))
        split += at[0]
    assert 0 < split < 10, 'the page ended near the heading in some of these'


@test
def a_long_list_keeps_its_numbers(ed):
    embed(ed, '<ol>' + ''.join(f'<li>item {i} end</li>' for i in range(1, 2501)) + '</ol>')
    found = re.findall(r'(\d+)\.\s*item (\d+) end', '\n'.join(paper(ed)))
    eq([a for a, _ in found], [b for _, b in found])
    eq(len(found), 2500)


class Picture(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(0.4)
        self.send_response(200)
        self.send_header('Content-Type', 'image/png')
        self.end_headers()
        self.wfile.write(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='))

    def log_message(self, *args):
        pass


@test
def a_picture_that_was_never_on_screen_is_waited_for(ed):
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Picture)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        for picture in (False, True):
            src = f'http://127.0.0.1:{server.server_port}/{ed.backend}.png'
            embed(ed, paras(3000) + (f'<p><img src="{src}" width="200"></p>' if picture else '') + '<p>last</p>')
            eq(ed.js("document.querySelectorAll('#host .tpw-dom img').length"), 0)
            data = ed.page.pdf(format='A4')
            eq(re.search(rb'/Subtype ?/Image', data) is not None, picture)
    finally:
        server.shutdown()


@test
def saved_html_prints_by_the_same_rules(ed):
    row = '<tr>' + ''.join(f'<td>valuevalue{i}</td>' for i in range(14)) + '</tr>'
    embed(ed, f'<p><mark>marked</mark></p><pre>{"call(argument) + " * 30}</pre><table>{row * 3}</table><p>{WORDS * 9}</p>')
    ed.js(TWICE)
    ed.js("""() => {
      const f = document.createElement('iframe');
      f.id = 'saved';
      f.style.cssText = 'width: 642px; height: 900px; border: 0';
      f.srcdoc = files.toHtml().replace('</body>', '<img style="width: 300px; height: 4000px"></body>');
      document.body.append(f);
      return new Promise((done) => { f.onload = () => done(); });
    }""")
    got = on_paper(ed, """(() => {
      const w = document.getElementById('saved').contentWindow, d = w.document;
      const right = (n) => { const r = d.createRange(); r.selectNodeContents(n); return r.getBoundingClientRect().right; };
      return {
        over: Math.max(...[...d.querySelectorAll('pre, td')].map(right)) - d.documentElement.clientWidth,
        colours: w.getComputedStyle(d.body).printColorAdjust, width: d.querySelector('body > p').getBoundingClientRect().width,
        picture: d.querySelector('img').getBoundingClientRect().height < 900, head: w.getComputedStyle(d.querySelector('p')).orphans,
      };
    })()""")
    assert got.pop('over') <= 1, got
    assert got.pop('head', None) in ('2', None), got
    eq(got, {'colours': 'exact', 'width': 642, 'picture': True})


@test
def the_collaboration_page_prints_its_documents_only(ed):
    ed.page.goto(f'{BASE}/dom-collab.html' + ('?backend=mock' if ed.backend == 'mock' else ''))
    ed.page.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    ed.js("""() => {
      const { editor, view } = tpwc.clients.get('alice');
      editor.applyEdit(0, 0, Array.from({ length: 3000 }, (_, i) => `para ${i} end`).join('\\n') + '\\n', 1, 0, 0);
      view._sync();
    }""")
    pages = paper(ed)
    eq(numbers(pages)[:3000], list(range(3000)))
    text = '\n'.join(pages)
    eq([w for w in ('Latency', 'Go offline', 'Event log', 'unconfirmed') if w in text], [])


if __name__ == '__main__':
    run()
