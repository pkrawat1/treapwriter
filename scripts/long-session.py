#!/usr/bin/env python3
"""A working day in the editor, to see what grows or slows down over it.

    python3 scripts/long-session.py solo   [--keys 30000] [--pages 40]
    python3 scripts/long-session.py people [--keys 20000] [--pages 40]

`solo` is one person at dom.html. `people` is three at dom-collab.html over
treapwriter-server, with dropped connections, a client that sleeps, a tab in the
background and a server restart. Both print one line of numbers per stretch of
the day. A document that grows takes more by itself, so at the end the same
typing is timed again in a new page that opened the finished document: what
the day-old page takes beyond that is what the session left behind.

Needs the wasm build (./scripts/build-wasm.sh), Python Playwright with Chrome
and, for `people`, cargo build --release -p treapwriter-server.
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

BIN = os.path.join(ROOT, 'target', 'release', 'treapwriter-server')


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
    worker.js('() => { wd.timing = true; }')
    worker.page.keyboard.type(PROBE, delay=15)
    worker.page.wait_for_timeout(300)
    out = worker.times()
    worker.press('Mod+z', 3)
    return out


def solo(browser, base, opts):
    ready = 'window.tpw && window.tpw.ready'
    page, cdp = open_page(browser, f'{base}/dom.html', ready)
    desk = Desk()
    w = Worker(page, desk, opts.seed)
    w.js("""(html) => { tpw.view.selectAll(); wd.pasteHtml(html); tpw.editor.clearHistory(); }""", report_html(opts.pages, random.Random(opts.seed)))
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
        show(f'{w.keys} keys', {**w.times(), **kept(page, cdp), 'blocks': w.js('() => tpw.editor.blockCount()'), 's': round(time.time() - t0)})
    print('tasks', w.tasks, 'words', len(desk.words))
    wrong = desk.check(lambda words: w.js('(x) => wd.count(x)', words))
    old = {**probe(w), **kept(page, cdp)}
    json_doc = w.js('() => JSON.stringify(tpw.editor.toJSON())')
    page2, cdp2 = open_page(browser, f'{base}/dom.html', ready)
    w2 = Worker(page2, desk, 0)
    w2.js('(j) => { tpw.view.applyUntracked((e) => e.fromJSON(JSON.parse(j))); tpw.view.refresh(); tpw.editor.clearHistory(); }', json_doc)
    del json_doc
    new = {**probe(w2), **kept(page2, cdp2)}
    show('day-old', old)
    show('new page', new)
    return finish(wrong, page.wd_errors + page2.wd_errors)


# A tab nobody looks at draws no frames, and its timers run once a second.
# Headless Chrome keeps every page in the foreground, so the page is told.
BACKGROUND = """() => {
  const frame = window.requestAnimationFrame, timer = window.setTimeout;
  let hidden = false, held = new Map(), n = 1e9;
  window.requestAnimationFrame = (fn) => {
    if (!hidden) return frame.call(window, fn);
    held.set(++n, fn);
    return n;
  };
  const cancel = window.cancelAnimationFrame;
  window.cancelAnimationFrame = (id) => { if (!held.delete(id)) cancel.call(window, id); };
  window.setTimeout = (fn, ms, ...a) => timer.call(window, fn, hidden ? Math.max(1000, ms || 0) : ms, ...a);
  Object.defineProperty(document, 'visibilityState', { get: () => hidden ? 'hidden' : 'visible' });
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  window.background = (on) => {
    hidden = on;
    const now = held;
    if (!on) { held = new Map(); for (const fn of now.values()) frame.call(window, fn); }
    document.dispatchEvent(new Event('visibilitychange'));
    return now.size;
  };
}"""

# One more reader of the document: how long until it has it, and how much the
# server sends for that.
JOIN = """async ({ url, doc }) => {
  const { WsTransport } = await import('/src/ws-transport.js');
  const { loadBackend } = await import('/src/backend.js');
  const { TpwEditor } = await loadBackend();
  let bytes = 0;
  class Counting extends WebSocket {
    constructor(u) { super(u); this.addEventListener('message', (e) => { bytes += e.data.length; }); }
  }
  const editor = new TpwEditor(), t0 = performance.now();
  const t = new WsTransport({ url, doc, editor, author: 900, WebSocketImpl: Counting });
  t.connect();
  await t.ready();
  const out = { joinMs: Math.round(performance.now() - t0), joinKB: Math.round(bytes / 1000) };
  t.close();
  editor.free();
  return out;
}"""

STATE = """() => {
  const c = [...tpwc.clients.values()][0], t = c.transport;
  return { quiet: t.isQuiescent(), version: c.editor.collabVersion(), hash: c.editor.docHash(), status: t.status };
}"""


def people(browser, server, opts):
    doc, ready = 'day', 'window.tpwc && window.tpwc.ready'
    ws = f'ws://127.0.0.1:{server.port}/ws'
    desk, team, errors = Desk(), [], []

    def join(i, name):
        page, cdp = open_page(browser, f'{server.base}/dom-collab.html?ws={ws}&doc={doc}&clients=1&author={10 + i}&name={name}', ready)
        page.evaluate(BACKGROUND)
        cdp.send('Debugger.enable')
        w = Worker(page, desk, opts.seed * 10 + i)
        w.name, w.cdp, w.asleep = name, cdp, False
        return w

    def same(timeout=120):
        """Waits until everyone has the server's document."""
        end, last = time.time() + timeout, None
        while time.time() < end:
            last = [w.js(STATE) for w in team]
            if all(s['quiet'] for s in last) and len({(s['version'], s['hash']) for s in last}) == 1 and server.hash(doc) == last[0]['hash']:
                return True
            time.sleep(0.1)
        print('NOT THE SAME', last, server.hash(doc))
        return False

    for i, name in enumerate(['Ada', 'Bo', 'Cy']):
        team.append(join(i, name))
    ada, bo, cy = team
    ada.js('(html) => { me().view.selectAll(); wd.pasteHtml(html); }', report_html(opts.pages, random.Random(opts.seed)))
    ok = same()
    for w in team:
        w.page.wait_for_timeout(500)
        w.js('() => me().view.editor.clearHistory()')
        w.times()

    def drop(w):
        w.js('() => { [...tpwc.clients.values()][0].transport.ws?.close(); }')

    def sleep(w, on):
        # Halts the page altogether, as a closed lid does; its socket stays.
        w.asleep = on
        w.cdp.send('Debugger.pause' if on else 'Debugger.resume')
        if on:
            time.sleep(0.5)  # it takes hold at the next statement that runs

    def offline(w, on):
        w.js("(on) => tpwc.setOffline([...tpwc.clients.keys()][0], on)", on)

    def row():
        out = {f'{w.name}': w.times() for w in team}
        for k in ('keys', 'median', 'p99', 'pause', 'by'):
            show(f'  {k}', {n: v[k] for n, v in out.items()})
        for w in team:
            show(f'  {w.name}', {**kept(w.page, w.cdp), 'open': w.js("() => document.querySelectorAll('.tpw-comment-card, .tpw-sug-card').length")})
        show('  server', {'rssMB': server.rss(), **server.disk(), **door.evaluate(JOIN, {'url': ws, 'doc': doc})})

    # In a page of its own, or a join would show as a pause of someone's.
    door, _ = open_page(browser, f'{server.base}/dom.html', 'window.tpw && window.tpw.ready')
    t0 = time.time()
    print(f'stretch 0: {opts.pages} pages', flush=True)
    row()
    events = ['nothing', 'connections drop', 'Cy sleeps', 'Bo in the background', 'Ada offline', 'server restarts', 'nothing', 'connections drop']
    for stretch in range(opts.stretches):
        event = events[stretch % len(events)]
        until = opts.keys * (stretch + 1) / opts.stretches
        if event == 'Cy sleeps':
            sleep(cy, True)
        if event == 'Bo in the background':
            bo.js('() => background(true)')
            at_work = [ada, cy]
        elif event == 'Cy sleeps':
            at_work = [ada, bo]
        else:
            at_work = team
        if event == 'Ada offline':
            offline(ada, True)
        turn = 0
        while sum(w.keys for w in team) < until:
            w = at_work[turn % len(at_work)]
            w.task()
            turn += 1
            if event == 'connections drop' and turn % 7 == 0:
                drop(w)
            if event == 'server restarts' and turn % 25 == 0:
                server.stop()
                for w in team:
                    w.task()
                server.start()
        if event == 'Cy sleeps':
            sleep(cy, False)
        held = bo.js('() => background(false)') if event == 'Bo in the background' else 0
        if event == 'Ada offline':
            offline(ada, False)
        t1 = time.time()
        ok = same() and ok
        settled = round(time.time() - t1, 1)
        ada.review()
        ok = same() and ok
        print(f'stretch {stretch + 1}: {sum(w.keys for w in team)} keys, {event}, the same after {settled} s'
              + (f', {held} frames waited' if held else '') + f', {round(time.time() - t0)} s', flush=True)
        row()
    wrong = []
    for w in team:
        wrong += desk.check(lambda words: w.js('(x) => wd.count(x)', words))
    team.append(join(3, 'Newcomer'))
    ok = same() and ok
    wrong += desk.check(lambda words: team[3].js('(x) => wd.count(x)', words))
    threads = [w.js("() => JSON.stringify([...me().comments.store.threads.values()].sort((a, b) => a.id < b.id ? -1 : 1))") for w in team]
    if len(set(threads)) != 1:
        print('COMMENTS DIFFER', [len(t) for t in threads])
        ok = False
    print('tasks', {w.name: (w.keys, w.tasks) for w in team})
    print('words', len(desk.words), 'threads', team[0].js('() => me().comments.store.threads.size'), 'version', ada.js(STATE)['version'])
    show('day-old', {**probe(ada), **kept(ada.page, ada.cdp)})
    show('newcomer', {**probe(team[3]), **kept(team[3].page, team[3].cdp)})
    for w in team:
        errors += w.page.wd_errors
    return finish(wrong, errors) and ok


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


if __name__ == '__main__':
    main()
