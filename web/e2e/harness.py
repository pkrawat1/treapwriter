"""Minimal runner for the DOM view's browser tests (no pytest needed).

Each test_*.py registers functions with @test; run.sh starts a server and
runs every file. A test runs once per backend unless it names its own.
TPW_BASE overrides the server URL, TPW_BACKENDS the backend list, and
TPW_BROWSER=firefox runs the same tests in the installed Firefox (firefox.py).
"""
import contextlib
import json
import os
import sys
import time
import traceback

from playwright.sync_api import sync_playwright

import firefox

BASE = os.environ.get('TPW_BASE', 'http://127.0.0.1:8751')
BACKENDS = [b for b in os.environ.get('TPW_BACKENDS', 'wasm,mock').split(',') if b]
MOD = 'Meta' if sys.platform == 'darwin' else 'Control'

FIREFOX = os.environ.get('TPW_BROWSER') == 'firefox'

_tests = []


def test(fn=None, *, backends=None, touch=None):
    """`touch` is the size of a touch screen to run on, as (width, height)."""
    def register(f):
        _tests.append((f, backends, touch))
        return f
    return register(fn) if fn else register


class Ed:
    """A page with the DOM view loaded, plus helpers that read the model."""

    def __init__(self, page, backend):
        self.page = page
        self.backend = backend
        self.kb = page.keyboard
        self.errors = []
        page.on('pageerror', lambda e: self.errors.append(str(e)))

    def open(self, query=''):
        q = f'?backend=mock{query and "&" + query}' if self.backend == 'mock' else (f'?{query}' if query else '')
        self.page.goto(f'{BASE}/dom.html{q}')
        self.page.wait_for_function('window.tpw && window.tpw.ready', timeout=15000)
        assert self.js('tpw.backend') == self.backend, f'wanted {self.backend}, got {self.js("tpw.backend")}'
        return self

    def js(self, expr, arg=None):
        return self.page.evaluate(expr, arg) if arg is not None else self.page.evaluate(expr)

    def leaves(self):
        """[kind, text, depth] for every leaf block, from the model."""
        return self.js("""(() => {
          const v = tpw.view, e = tpw.editor;
          const rows = [];
          const n = e.blockCount();
          const all = e.blocks(0, n);
          for (let i = 0; i < n; i++) {
            const next = all[i + 1];
            if (next && next.depth > all[i].depth) continue;
            rows.push([all[i].kind, all[i].text, all[i].depth]);
          }
          return rows;
        })()""")

    def texts(self):
        return [t for _, t, _ in self.leaves()]

    def sel(self):
        return self.js('tpw.view.getSelection()')

    def leaf(self, text, nth=0):
        """Model row of the nth rendered leaf whose text starts with `text`."""
        row = self.js("""(a) => {
          const found = tpw.view.leaves.filter((r) => r.text.startsWith(a.text));
          const r = found[a.nth];
          return r ? { start: r.start, len: r.len, idx: r.idx, kind: r.kind, depth: r.depth, text: r.text } : null;
        }""", {'text': text, 'nth': nth})
        assert row, f'no leaf starting with {text!r}'
        return row

    def caret(self, text, off=0, nth=0):
        """Places the caret `off` units into the leaf starting with `text`
        (off=None: at its end)."""
        r = self.leaf(text, nth)
        pos = r['start'] + (r['len'] if off is None else off)
        self.select(pos, pos)
        return pos

    def select(self, anchor, head):
        self.js('(a) => { tpw.view.focus(); tpw.view.setSelection(a.anchor, a.head); }', {'anchor': anchor, 'head': head})

    def dom_sel(self):
        """The DOM selection mapped back through the view."""
        return self.js("""(() => {
          const s = document.getSelection();
          return { anchor: tpw.view.domToPos(s.anchorNode, s.anchorOffset), head: tpw.view.domToPos(s.focusNode, s.focusOffset) };
        })()""")

    def html(self):
        return self.js("document.getElementById('editor').innerHTML")

    def type(self, text, delay=0):
        self.kb.type(text, delay=delay)

    def press(self, key):
        self.kb.press(key.replace('Mod', MOD))

    def check_no_errors(self):
        assert not self.errors, f'page errors: {self.errors}'


def eq(a, b, msg=''):
    assert a == b, f'{msg}\n  got:      {a!r}\n  expected: {b!r}'


@contextlib.contextmanager
def launch():
    if FIREFOX:
        browser = firefox.Browser()
        try:
            yield browser
        finally:
            browser.close()
        return
    with sync_playwright() as p:
        browser = p.chromium.launch(channel='chrome', headless=True)
        yield browser
        browser.close()


def run():
    results = []
    skipped = 0
    with launch() as browser:
        for fn, only, touch in _tests:
            # A file may import helpers from another test file, not its tests.
            if fn.__module__ != '__main__':
                continue
            for backend in (only or BACKENDS):
                if backend not in BACKENDS:
                    continue
                width, height = touch or (1200, 900)
                how = {'has_touch': True, 'is_mobile': True} if touch and not FIREFOX else {}
                ctx = browser.new_context(viewport={'width': width, 'height': height}, **how)
                page = ctx.new_page()
                ed = Ed(page, backend)
                name = f'{fn.__module__}.{fn.__name__}[{backend}]'
                t0 = time.time()
                try:
                    ret = fn(ed)
                    ed.check_no_errors()
                    results.append((name, True, ret))
                    extra = f' {json.dumps(ret)}' if ret is not None else ''
                    print(f'PASS {name} ({time.time() - t0:.1f}s){extra}', flush=True)
                except firefox.Unsupported as e:
                    skipped += 1
                    print(f'SKIP {name}: {e}', flush=True)
                except Exception:
                    results.append((name, False, None))
                    print(f'FAIL {name}\n{traceback.format_exc()}', flush=True)
                finally:
                    ctx.close()
    failed = [n for n, ok, _ in results if not ok]
    print(f'{len(results) - len(failed)} passed, {len(failed)} failed' + (f', {skipped} skipped' if skipped else ''), flush=True)
    sys.exit(1 if failed else 0)
