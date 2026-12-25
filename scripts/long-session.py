#!/usr/bin/env python3
"""A working day in the editor, to see what grows or slows down over it.

    python3 scripts/long-session.py solo   [--keys 30000] [--pages 40]
    python3 scripts/long-session.py people [--keys 20000] [--pages 40]

`solo` is one person at dom.html. `people` is three at dom-collab.html over
wordgard-server, with dropped connections, a client that sleeps, a tab in the
background and a server restart. Both print one line of numbers per stretch of
the day. A document that grows takes more by itself, so at the end the same
typing is timed again in a new page that opened the finished document: what
the day-old page takes beyond that is what the session left behind.

Needs the wasm build (./scripts/build-wasm.sh), Python Playwright with Chrome
and, for `people`, cargo build --release -p wordgard-server.
Exits non-zero when copies differ or something written is missing.
"""
import argparse
import json
import os
import random
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'web', 'e2e'))

from playwright.sync_api import sync_playwright  # noqa: E402

from workday import Desk, Worker, kept, report_html  # noqa: E402

BIN = os.path.join(ROOT, 'target', 'release', 'wordgard-server')


def show(name, row):
    print(f'{name:<12}' + ' '.join(f'{k}={v}' for k, v in row.items()), flush=True)


class Server:
    def __init__(self, data):
        self.data, self.port, self.proc = data, 0, None
        self.start()

    def start(self):
        args = [BIN, '--port', str(self.port), '--web', os.path.join(ROOT, 'web'), '--data', self.data]
        self.proc = subprocess.Popen(args, stdout=subprocess.PIPE, text=True)
        line = self.proc.stdout.readline()
        self.port = int(line.split('127.0.0.1:')[1].split()[0].strip('/'))
        self.base = f'http://127.0.0.1:{self.port}'

    def stop(self):
        self.proc.kill()
        self.proc.wait()

    def rss(self):
        out = subprocess.run(['ps', '-o', 'rss=', '-p', str(self.proc.pid)], capture_output=True, text=True).stdout
        return round(int(out) / 1024, 1)

    def disk(self):
        return {f.split('.', 1)[1]: round(os.path.getsize(os.path.join(self.data, f)) / 1e6, 2) for f in sorted(os.listdir(self.data))}

    def hash(self, doc):
        with urllib.request.urlopen(f'{self.base}/api/docs/{doc}') as r:
            return json.load(r)['hash']


def open_page(browser, url, ready):
    ctx = browser.new_context(viewport={'width': 1200, 'height': 900})
    page = ctx.new_page()
    page.wd_errors = []
    page.on('pageerror', lambda e: page.wd_errors.append(str(e)))
    page.goto(url)
    page.wait_for_function(ready, timeout=60000)
    cdp = ctx.new_cdp_session(page)
    cdp.send('Performance.enable')
    return page, cdp


PROBE = 'the same two hundred letters typed again by the same hand in the same place of the report ' * 2


def probe(worker):
    """The same typing, for the page at the end of its day and for a new one."""
    worker.js("""() => {
      const v = me().view, e = v.editor, n = e.blockCount();
      for (let i = n >> 1; i < n; i++) {
        const b = e.blocks(i, i + 1)[0];
        if (b.kind === 0 && b.depth === 0 && b.text.length > 100) { v.focus(); v.setCaret(b.start + 40); return; }
      }
    }""")
    worker.page.wait_for_timeout(1500)
    worker.times()
    worker.typed(PROBE)
    worker.page.wait_for_timeout(300)
    out = worker.times()
    worker.press('Mod+z', 3)
    return out


def solo(browser, base, opts):
    ready = 'window.wg && window.wg.ready'
    page, cdp = open_page(browser, f'{base}/dom.html', ready)
    desk = Desk()
    w = Worker(page, desk, opts.seed)
    w.js("""(html) => { wg.view.selectAll(); wd.pasteHtml(html); wg.editor.clearHistory(); }""", report_html(opts.pages, random.Random(opts.seed)))
    page.wait_for_timeout(1500)
    w.times()
    show('start', kept(page, cdp))
    t0 = time.time()
    for stretch in range(opts.stretches):
        until = opts.keys * (stretch + 1) / opts.stretches
        while w.keys < until:
            w.task()
            if w.rng.random() < 0.02:
                w.review()
        show(f'{w.keys} keys', {**w.times(), **kept(page, cdp), 'blocks': w.js('() => wg.editor.blockCount()'), 's': round(time.time() - t0)})
    print('tasks', w.tasks, 'words', len(desk.words))
    wrong = desk.check(lambda words: w.js('(x) => wd.count(x)', words))
    old = {**probe(w), **kept(page, cdp)}
    json_doc = w.js('() => JSON.stringify(wg.editor.toJSON())')
    page2, cdp2 = open_page(browser, f'{base}/dom.html', ready)
    w2 = Worker(page2, desk, 0)
    w2.js('(j) => { wg.view.applyUntracked((e) => e.fromJSON(JSON.parse(j))); wg.view.refresh(); wg.editor.clearHistory(); }', json_doc)
    del json_doc
    new = {**probe(w2), **kept(page2, cdp2)}
    show('day-old', old)
    show('new page', new)
    return finish(wrong, page.wd_errors + page2.wd_errors)


def finish(wrong, errors):
    if wrong:
        print(f'LOST OR DOUBLED: {len(wrong)} words, such as {wrong[:8]}')
    if errors:
        print(f'PAGE ERRORS: {len(errors)}, such as {errors[:3]}')
    print('OK' if not wrong and not errors else 'FAILED')
    return not wrong and not errors


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('who', choices=['solo', 'people'])
    ap.add_argument('--keys', type=int, default=30000)
    ap.add_argument('--pages', type=int, default=40)
    ap.add_argument('--stretches', type=int, default=8)
    ap.add_argument('--seed', type=int, default=1)
    opts = ap.parse_args()
    with tempfile.TemporaryDirectory() as data, sync_playwright() as p:
        server = Server(data)
        browser = p.chromium.launch(channel='chrome', headless=True)
        try:
            ok = solo(browser, server.base, opts) if opts.who == 'solo' else people(browser, server, opts)
        finally:
            browser.close()
            server.stop()
    sys.exit(0 if ok else 1)


main()
