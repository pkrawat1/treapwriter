"""The editor on a page whose content security policy lets in nothing but the
host's own files: no inline script or style, no eval, nothing from elsewhere
(serve.py sends it with ?csp=strict). What the policy refuses, the browser
drops without a word to the page, so each test looks at what a person would
see and at the browser's own list of what it refused."""
import time

from harness import BASE, MOD, eq, run, test

PASTE = """(a) => {
  const dt = new DataTransfer();
  dt.setData('text/html', a.html);
  dt.setData('text/plain', a.text);
  document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}"""

# Recorded from the first script on: the page cannot switch it off.
WATCH = """
window.__refused = [];
document.addEventListener('securitypolicyviolation', (e) => {
  window.__refused.push(`${e.violatedDirective} ${e.blockedURI} ${(e.sourceFile || '').split('/').pop()}:${e.lineNumber}`);
});
"""


def open_strict(ed):
    ed.page.add_init_script(WATCH)
    q = 'csp=strict' + ('&backend=mock' if ed.backend == 'mock' else '')
    ed.page.goto(f'{BASE}/dom.html?{q}')
    # Not wait_for_function: that puts a script into the page as text, which
    # is one of the things the policy refuses.
    for _ in range(300):
        if ed.js('Boolean(window.tpw && window.tpw.ready)'):
            break
        time.sleep(0.05)
    else:
        raise AssertionError(f'the editor did not start: {ed.errors} {ed.js("window.__refused")}')
    eq(ed.js('tpw.backend'), ed.backend)
    policy = ed.js("fetch(location.href).then((r) => r.headers.get('content-security-policy'))")
    assert policy and "style-src 'self'" in policy and 'unsafe-inline' not in policy, policy


def refused(ed):
    return sorted(set(ed.js('window.__refused')))


def frames(ed, n=3):
    ed.js(f"new Promise((r) => {{ let n = {n}; const f = () => (--n ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); }})")


@test
def the_page_starts_and_the_browser_refuses_nothing(ed):
    open_strict(ed)
    ed.caret('This page edits', 0)
    ed.type('typed ')
    frames(ed)
    assert ed.texts()[1].startswith('typed This page edits'), ed.texts()[:3]
    eq(refused(ed), [])


@test
def find_shows_its_bar_and_marks_its_matches(ed):
    open_strict(ed)
    ed.js('tpw.view.focus()')
    ed.press('Mod+f')
    ed.type('page')
    frames(ed, 6)
    bar = ed.js("""(() => {
      const bar = document.querySelector('.tpw-find');
      const cs = getComputedStyle(bar);
      return { position: cs.position, display: cs.display, radius: cs.borderTopLeftRadius };
    })()""")
    # Without its rules the bar is a row of bare buttons at the end of the page.
    eq(bar, {'position': 'fixed', 'display': 'flex', 'radius': '6px'})
    shown = ed.js("""(() => {
      const name = tpw.view.highlights.nameOf('find');
      const marked = [...(CSS.highlights.get(name) ?? [])].length + [...(CSS.highlights.get(tpw.view.highlights.nameOf('find-current')) ?? [])].length;
      const leaf = document.querySelector('#editor [data-tpw-leaf], #editor p, #editor h1');
      return { marked, colour: getComputedStyle(leaf, `::highlight(${name})`).backgroundColor };
    })()""")
    assert shown['marked'] > 0, shown
    # The colour of a match, which is all that tells it from the text around.
    assert shown['colour'] not in ('rgba(0, 0, 0, 0)', 'transparent', ''), shown
    eq(refused(ed), [])


@test
def a_find_pattern_is_tried_in_a_worker_the_policy_lets_load(ed):
    open_strict(ed)
    ed.js('tpw.view.focus()')
    ed.press('Mod+f')
    ed.page.click('.tpw-find-opt[title^="Regular"]')
    ed.page.fill('.tpw-find-input', '(pa|ge)+')
    for _ in range(200):
        if ed.js("document.querySelector('.tpw-find-count').dataset.count") not in (None, '0'):
            break
        time.sleep(0.05)
    assert int(ed.js("document.querySelector('.tpw-find-count').dataset.count")) > 0
    # Not the way round a worker that did not load: there was one.
    eq(ed.js('tpw.find.trial._none'), False)
    eq(refused(ed), [])


@test
def the_word_count_has_its_bar(ed):
    open_strict(ed)
    frames(ed)
    eq(ed.js("getComputedStyle(document.querySelector('.tpw-statusbar')).display"), 'flex')
    eq(refused(ed), [])


@test
def a_paste_from_another_program_keeps_its_formats(ed):
    """A pasted page says bold and colour in style attributes, which the
    policy would keep a page from applying. Reading them is not applying."""
    open_strict(ed)
    ed.caret('This page edits', 0)
    html = ('<meta charset="utf-8"><b style="font-weight:normal" id="docs-internal-guid-1">'
            '<span style="color:#ff0000;font-weight:700;font-style:italic">Styled</span></b>')
    ed.js(PASTE, {'html': html, 'text': 'Styled'})
    frames(ed)
    run_of = ed.js("""(() => {
      const el = [...document.querySelectorAll('#editor em')].find((e) => e.textContent === 'Styled');
      const cs = el && getComputedStyle(el);
      return el ? { colour: cs.color, italic: cs.fontStyle, bold: Number(cs.fontWeight) >= 600 } : null;
    })()""")
    eq(run_of, {'colour': 'rgb(255, 0, 0)', 'italic': 'italic', 'bold': True})
    eq(refused(ed), [])


@test
def the_toolbar_and_its_menus_open(ed):
    open_strict(ed)
    ed.caret('This page edits', 0)
    count = ed.js("""(async () => {
      let n = 0;
      for (const b of document.querySelectorAll('.tpw-toolbar button')) {
        if (b.disabled || /print|open|download|export/i.test(b.title + b.textContent)) continue;
        b.click();
        n++;
        await new Promise((r) => requestAnimationFrame(r));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
      return n;
    })()""")
    assert count > 10, count
    frames(ed)
    eq(refused(ed), [])


run()
