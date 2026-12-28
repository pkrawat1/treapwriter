#!/usr/bin/env python3
"""Browser checks of the pages that talk to treapwriter-server.

collab-ws.html: two people typing, offline spells, a dropped socket.
dom-collab.html?ws=...: comments, a server that comes back without its
documents, and the question before a tab with unsent work closes.

Needs the wasm build (./scripts/build-wasm.sh), the server binary
(cargo build -p treapwriter-server) and Python Playwright with Chrome.

    python3 scripts/e2e-collab-ws.py [--port 8760] [--shots DIR]

Exits non-zero on the first failed check.
"""

import argparse
import contextlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target", "debug", "treapwriter-server")


def free_port(lo=8750, hi=8799):
    for port in range(lo, hi + 1):
        with socket.socket() as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise SystemExit("no free port in 8750-8799")


def wait_until(fn, what, timeout=10.0):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.05)
    raise AssertionError(f"timed out: {what}")


class Server:
    """treapwriter-server on one port, to stop and start again under a page."""

    def __init__(self, port, data=None):
        self.port, self.data, self.proc = port, data, None
        self.base = f"http://127.0.0.1:{port}"
        self.start()

    def start(self):
        args = [BIN, "--port", str(self.port), "--web", os.path.join(ROOT, "web")]
        if self.data:
            args += ["--data", self.data]
        self.proc = subprocess.Popen(args, stdout=subprocess.PIPE, text=True)
        line = self.proc.stdout.readline()
        assert "listening" in line, line

    def stop(self):
        self.proc.terminate()
        self.proc.wait(timeout=5)

    def doc(self, doc):
        with urllib.request.urlopen(f"{self.base}/api/docs/{doc}") as r:
            return json.load(r)


@contextlib.contextmanager
def server_on(port, data=None):
    server = Server(port, data)
    try:
        yield server
    finally:
        server.stop()


def watch_errors(page):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    return errors


def typing_and_reconnects(ctx, server, shots):
    doc = f"e2e{int(time.time())}"
    pages = []
    for name in ("Ada", "Lin"):
        page = ctx.new_page()
        errors = watch_errors(page)
        page.goto(f"{server.base}/collab-ws.html?doc={doc}&name={name}")
        page.wait_for_function("window.tpwTransport && window.tpwTransport.joined && window.tpwView")
        pages.append((page, errors))
    (a, a_err), (b, b_err) = pages

    def text(page):
        return page.evaluate("tpwEditor.textContent(0, tpwEditor.len())")

    def quiet_and_synced():
        hashes = []
        for page, _ in pages:
            if not page.evaluate("tpwTransport.isQuiescent()"):
                return False
            hashes.append(page.evaluate("[tpwEditor.docHash(), tpwEditor.collabVersion()]"))
        snap = server.doc(doc)
        return all(h == [snap["hash"], snap["version"]] for h in hashes)

    # Ada types at the start of the first line; Lin sees it.
    a.click("#editor", position={"x": 20, "y": 14})
    a.keyboard.press("Home")
    a.keyboard.type("Hello from Ada. ")
    wait_until(lambda: "Hello from Ada." in text(b), "Ada's text at Lin")

    # A new line keeps the letters in the order they were typed.
    a.keyboard.press("Enter")
    a.keyboard.type("def")
    a.keyboard.press("Enter")
    a.keyboard.type("ghi. ")
    lines = "Hello from Ada. \ufdd1\ufdd0def\ufdd1\ufdd0ghi. "
    wait_until(lambda: lines in b.evaluate("tpwEditor.text(0, tpwEditor.len())"), "Ada's new lines at Lin")

    # Lin sees Ada's caret, drawn after Ada's text.
    caret = b.locator(".tpw-remote-caret")
    wait_until(lambda: caret.count() == 1 and caret.first.is_visible(), "Ada's caret at Lin")
    label = b.locator(".tpw-remote-caret-label").first.text_content()
    assert label == "Ada", label
    x_before = caret.first.bounding_box()["x"]
    a.keyboard.type("More.")
    wait_until(lambda: caret.first.bounding_box()["x"] > x_before + 5, "Ada's caret moved right at Lin")

    # Both type concurrently into the same line.
    b.click("#editor", position={"x": 20, "y": 14})
    b.keyboard.press("End")
    for i in range(10):
        a.keyboard.type("a")
        b.keyboard.type("b")
    wait_until(quiet_and_synced, "convergence after concurrent typing")
    assert "b" * 10 in text(a).replace("a", ""), text(a)

    # Lin goes offline, keeps typing; Ada types; Lin comes back and both converge.
    b.click("#offline-btn")
    wait_until(lambda: b.evaluate("tpwTransport.status") == "offline", "Lin offline")
    b.click("#editor", position={"x": 20, "y": 14})
    b.keyboard.press("End")
    b.keyboard.type(" offline words")
    a.keyboard.type(" online words")
    time.sleep(0.3)
    assert "offline words" not in text(a)
    b.click("#offline-btn")
    wait_until(quiet_and_synced, "convergence after reconnect")
    assert "offline words" in text(a) and "online words" in text(b)

    # A network drop (socket closed under the page) reconnects by itself.
    b.click("#editor", position={"x": 20, "y": 14})
    b.keyboard.press("End")
    b.evaluate("tpwTransport.ws.close()")
    b.keyboard.type(" after drop")
    wait_until(quiet_and_synced, "convergence after a dropped socket")
    assert "after drop" in text(a)

    state = (
        "({joined: tpwTransport.joined, status: tpwTransport.status, peers: tpwTransport.peers.size,"
        " rs: tpwTransport.ws && tpwTransport.ws.readyState, timer: !!tpwTransport.reconnectTimer})"
    )
    for page, _ in pages:
        try:
            wait_until(
                lambda: page.evaluate("tpwTransport.joined && tpwTransport.peers.size === 1"),
                "each page joined and seeing the other",
                timeout=5,
            )
        except AssertionError:
            print([pg.evaluate(state) for pg, _ in pages], file=sys.stderr)
            raise
    badge = a.locator("#sync-badge")
    wait_until(lambda: badge.text_content() == "in sync with server", "sync badge")

    if shots:
        os.makedirs(shots, exist_ok=True)
        a.screenshot(path=os.path.join(shots, "ada.png"))
        b.screenshot(path=os.path.join(shots, "lin.png"))
    assert not a_err and not b_err, (a_err, b_err)
    a.close()
    b.close()


class DomPage:
    """dom-collab.html with one editor on the server's `doc`."""

    def __init__(self, ctx, server, doc, name, author):
        self.page = ctx.new_page()
        self.errors = watch_errors(self.page)
        self.url = (
            f"{server.base}/dom-collab.html?clients=1&doc={doc}&name={name}&author={author}"
            f"&ws=ws://127.0.0.1:{server.port}/ws"
        )
        self.open()

    def open(self):
        self.page.goto(self.url)
        self.wait_ready()

    def wait_ready(self):
        self.page.wait_for_function("window.tpwc && window.tpwc.ready")

    def js(self, body, arg=None):
        """`body` with `c`, the page's one editor column, in scope."""
        return self.page.evaluate(f"(arg) => {{ const c = tpwc.clients.get('c0'); return ({body}); }}", arg)

    def text(self):
        return self.js("c.editor.textContent(0, c.editor.len())")

    def type_at_start(self, text):
        self.js("(c.view.focus(), c.view.setCaret(1))")
        self.page.keyboard.type(text)

    def quiet(self):
        return self.js("c.transport.isQuiescent()")

    def cards(self):
        return self.page.locator(".tpw-comment-card[data-thread]").count()

    def highlights(self):
        return self.page.locator("#c0-editor .tpw-comment.tpw-comment-on").count()

    def bars(self):
        return self.page.locator(".tpw-kept-copy").count()

    def closes_silently(self):
        """Ask the page to close; False if it asked back (and stays open)."""
        asked = []

        def on_dialog(d):
            asked.append(d.type)
            d.dismiss()

        self.page.on("dialog", on_dialog)
        self.page.close(run_before_unload=True)
        end = time.time() + 2
        while time.time() < end and not asked and not self.page.is_closed():
            time.sleep(0.05)
            if not self.page.is_closed():
                with contextlib.suppress(Exception):
                    self.page.evaluate("0")
        assert not asked or asked == ["beforeunload"], asked
        return self.page.is_closed()


def same(server, doc, *pages):
    def check():
        if not all(p.quiet() for p in pages):
            return False
        snap = server.doc(doc)
        return all(p.js("[c.editor.docHash(), c.editor.collabVersion()]") == [snap["hash"], snap["version"]] for p in pages)

    return check


def comments_are_shared_and_kept(ctx, server, shots):
    doc = f"notes{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ben = DomPage(ctx, server, doc, "Ben", 12)
    ann.type_at_start("Wow \U0001F389 ")
    ann.js("c.comments.addComment('is this right?', 1, 7).id")
    wait_until(lambda: ben.cards() == 1 and ben.highlights() == 1, "one card and one highlight at Ben")
    ben.js("c.comments.reply([...c.comments.store.threads.keys()][0], 'yes')")
    wait_until(lambda: ann.page.locator(".tpw-comment-card", has_text="yes").count() == 1, "Ben's reply at Ann")

    ann.page.reload()
    ann.wait_ready()
    wait_until(lambda: ann.cards() == 1 and ann.highlights() == 1, "the card after Ann reloads")
    assert ann.page.locator(".tpw-comment-card", has_text="yes").count() == 1
    wait_until(same(server, doc, ann, ben), "both pages in step")

    # Through a restart of a server that keeps its documents, nobody is told
    # anything, and what was said meanwhile arrives.
    server.stop()
    ann.js("c.comments.reply([...c.comments.store.threads.keys()][0], 'said offline')")
    server.start()
    wait_until(
        lambda: ben.page.locator(".tpw-comment-card", has_text="said offline").count() == 1,
        "the reply made while the server was down",
    )
    assert ann.bars() == ben.bars() == 0
    if shots:
        ben.page.screenshot(path=os.path.join(shots, "comments.png"))
    assert not ann.errors and not ben.errors, (ann.errors, ben.errors)
    assert ann.closes_silently() and ben.closes_silently(), "nothing was unsent"


def an_emptied_server_offers_the_copies(ctx, server, shots):
    doc = f"gone{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ben = DomPage(ctx, server, doc, "Ben", 12)
    ann.type_at_start("Kept \U0001F389 by both. ")
    ann.js("c.comments.addComment('and this too', 1, 5).id")
    wait_until(lambda: ben.cards() == 1, "Ann's comment at Ben")
    ann.js("c.view.insertTable(2, 2)")
    ann.js("c.view.command((ctx) => (ctx.editor.tableMergeCells(c.view.leaves.find((r) => r.depth > 1).start, 0, 0, 0, 1, ctx.author, ctx.now()), null))")
    ann.js("c.transport.submit()")
    wait_until(same(server, doc, ann, ben), "both pages in step")
    server.stop()
    ann.type_at_start("Ann offline. ")
    before = ann.text()
    whole = ann.js("JSON.stringify(c.editor.toJSON())")
    assert "colspan" in whole and "Ann offline" in before
    server.start()

    wait_until(lambda: ann.bars() == 1 and ben.bars() == 1, "a restore bar on both pages")
    assert "Kept" not in ann.text() and "Kept" not in ben.text(), "both show what the server has"
    assert ann.cards() == ben.cards() == 0
    assert "had not reached it" in ann.page.locator(".tpw-kept-copy").text_content()
    if shots:
        ann.page.screenshot(path=os.path.join(shots, "restore.png"))
    assert not ann.closes_silently(), "Ann's copy would go with the page"

    with ann.page.expect_download() as d:
        ann.page.click(".tpw-kept-copy button:has-text('Download')")
    with open(d.value.path()) as f:
        saved = json.load(f)
    assert saved["comments"]["threads"][0]["text"] == "and this too"
    assert ann.js("(c.editor.constructor, (() => { const e = new c.editor.constructor(); e.fromJSON(arg); return JSON.stringify(e.toJSON()); })())", saved) == whole

    ann.page.click(".tpw-kept-copy button:has-text('Restore my copy')")
    wait_until(lambda: ben.text() == before, "Ann's copy at Ben")
    wait_until(same(server, doc, ann, ben), "both pages in step after the restore")
    assert ann.js("JSON.stringify(c.editor.toJSON())") == whole
    assert ann.bars() == 0
    wait_until(lambda: ben.cards() == 1 and ben.highlights() == 1, "the comment is back at Ben")
    # Ben's copy lacks what Ann typed offline, so it stays his to decide on.
    assert ben.bars() == 1
    ben.page.click(".tpw-kept-copy button:has-text('Dismiss')")
    assert ben.bars() == 0

    # Undo takes the restore back in one press, for everyone.
    ann.js("c.view.focus()")
    ann.page.keyboard.press("Meta+z" if sys.platform == "darwin" else "Control+z")
    wait_until(lambda: "Kept" not in ben.text(), "the restore undone at Ben")

    # Again with nothing unsent: one restore settles both bars.
    ann.page.keyboard.press("Meta+Shift+z" if sys.platform == "darwin" else "Control+Shift+z")
    wait_until(lambda: ben.text() == before and same(server, doc, ann, ben)(), "the redo at Ben")
    server.stop()
    server.start()
    wait_until(lambda: ann.bars() == 1 and ben.bars() == 1, "a bar on both pages again")
    ben.page.click(".tpw-kept-copy button:has-text('Restore my copy')")
    wait_until(lambda: ann.text() == before, "Ben's copy at Ann")
    wait_until(lambda: ann.bars() == 0 and ben.bars() == 0, "the other bar goes by itself")
    assert not ann.errors and not ben.errors, (ann.errors, ben.errors)
    ann.page.close()
    ben.page.close()


def a_comment_only_one_page_has_survives_the_restore(ctx, server, _shots):
    """Everybody has the same text, so one restore settles every bar, and what
    a page still had to say in the comments goes along."""
    doc = f"reply{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ben = DomPage(ctx, server, doc, "Ben", 12)
    thread = "[...c.comments.store.threads.keys()][0]"
    replies = f"c.comments.store.get({thread})?.replies.map((r) => r.text)"
    ann.type_at_start("Wow \U0001F389 ")
    ann.js("c.comments.addComment('is this right?', 1, 7).id")
    wait_until(lambda: ben.cards() == 1, "Ann's comment at Ben")
    wait_until(same(server, doc, ann, ben), "both pages in step")
    server.stop()
    ben.js(f"c.comments.reply({thread}, 'not sent')")
    server.start()
    wait_until(lambda: ann.bars() == 1 and ben.bars() == 1, "a bar on both pages")
    ann.page.click(".tpw-kept-copy button:has-text('Restore my copy')")
    wait_until(lambda: ben.bars() == 0, "Ben's bar to go")
    wait_until(lambda: ann.js(replies) == ben.js(replies) == ["not sent"], "Ben's reply on both pages")

    # Ben comes back after the restore, to the very document he had. What he
    # has besides it is a reply everybody saw, and Ann's copy lacks.
    ann.page.click(".offline-btn")
    ben.js(f"c.comments.reply({thread}, 'sent')")
    wait_until(ben.quiet, "the reply to be sent")
    ben.page.click(".offline-btn")
    server.stop()
    server.start()
    ann.page.click(".offline-btn")
    ann.page.click(".tpw-kept-copy button:has-text('Restore my copy')")
    wait_until(same(server, doc, ann), "Ann's copy at the server")
    ben.page.click(".offline-btn")
    wait_until(lambda: ann.js(replies) == ben.js(replies) == ["not sent", "sent"], "the sent one on both pages")
    assert ben.bars() == 0
    wait_until(same(server, doc, ann, ben), "both pages in step again")
    assert ann.closes_silently() and ben.closes_silently()
    assert not ann.errors and not ben.errors, (ann.errors, ben.errors)


def the_canvas_page_offers_its_copy_too(ctx, server, _shots):
    doc = f"canvas{int(time.time())}"
    page = ctx.new_page()
    errors = watch_errors(page)
    page.goto(f"{server.base}/collab-ws.html?doc={doc}&name=Ada")
    page.wait_for_function("window.tpwTransport && window.tpwTransport.joined && window.tpwView")
    page.click("#editor")
    page.keyboard.type("Typed before. ")
    page.wait_for_function("window.tpwTransport.isQuiescent()")
    text = page.evaluate("window.tpwEditor.textContent(0, window.tpwEditor.len())")
    assert "Typed before." in text
    server.stop()
    server.start()
    page.click("button:has-text('Restore my copy')")
    wait_until(lambda: "Typed before." in json.dumps(server.doc(doc)["snapshot"]), "the copy at the server")
    page.wait_for_function("window.tpwTransport.isQuiescent()")
    assert page.evaluate("window.tpwEditor.textContent(0, window.tpwEditor.len())") == text
    assert page.locator(".tpw-kept-copy").count() == 0
    assert not errors, errors
    page.close()


def closing_with_unsent_work_asks_first(ctx, server, _shots):
    doc = f"close{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ann.type_at_start("sent")
    wait_until(ann.quiet, "the text to be sent")
    ann.page.click(".offline-btn")
    ann.type_at_start("unsent ")
    assert not ann.closes_silently(), "closed with unsent edits"
    ann.page.click(".offline-btn")
    wait_until(ann.quiet, "the rest to be sent")
    assert ann.closes_silently(), "asked with nothing unsent"


def a_page_that_closes_takes_its_upload_with_it(ctx, server, _shots):
    doc = f"upload{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    bea = DomPage(ctx, server, doc, "Bea", 12)
    ann.type_at_start("a picture:")
    wait_until(lambda: "a picture:" in bea.text(), "the text to reach the other page")
    before = bea.text()
    ann.js("""(c.view.use({ uploadImage: () => new Promise(() => {}) }),
        c.view._insertImageFiles([new File([new Uint8Array(8)], 'shot.png', { type: 'image/png' })]))""")
    wait_until(lambda: "tpw-upload:" in bea.text(), "the placeholder to reach the other page")
    wait_until(ann.quiet, "the placeholder to be sent")
    # The page asks first, and is told to close all the same.
    ann.page.once("dialog", lambda d: d.accept())
    ann.page.close(run_before_unload=True)
    wait_until(lambda: bea.text() == before, "the placeholder to go")
    assert not bea.errors, bea.errors


def refusals(at):
    """Has the page keep what the server refuses in window.refused."""
    at.page.evaluate("""() => {
      window.refused = [];
      const { transport } = tpwc.clients.get('c0');
      const tell = transport.onEvent;
      transport.onEvent = (e) => {
        if (e.type === 'rejected') window.refused.push(e.message);
        tell(e);
      };
    }""")


def paste(at, html):
    at.page.evaluate("""(html) => {
      const dt = new DataTransfer();
      dt.setData('text/html', html);
      tpwc.clients.get('c0').view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""", html)


def hundreds_of_pasted_footnotes_reach_everyone(ctx, server, _shots):
    """In one paragraph too, as the server limits what one block may have, then
    all deleted, brought back and suggested to go while a peer writes in one."""
    doc = f"notes{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ben = DomPage(ctx, server, doc, "Ben", 12)
    n = 600
    ref = lambda i: f'word{i}<sup><a href="#n{i}" id="r{i}" role="doc-noteref">{i}</a></sup> '
    one = "".join(ref(i) for i in range(n // 2))
    each = "".join(f"<p>{ref(i)}</p>" for i in range(n // 2, n))
    notes = "".join(f'<li id="n{i}"><p>says <b>{i}</b></p><p>more</p></li>' for i in range(n))
    html = f'<p>{one}</p>{each}<section role="doc-endnotes"><ol>{notes}</ol></section>'
    for at in (ann, ben):
        refusals(at)
    ann.js("(c.view.focus(), c.view.setCaret(1))")
    paste(ann, html)
    # [references, notes that one leads to, blocks of notes, references struck]
    count = """(() => {
      const { entries, shape } = c.view.notes.index.readNow();
      return [shape.refs.size, [...shape.refs.keys()].filter((id) => shape.notes.has(id)).length, entries.filter((e) => e.note).length, shape.struck.size];
    })()"""

    def everywhere(want, what):
        for at, name in ((ann, "Ann"), (ben, "Ben")):
            wait_until(lambda: at.js(count) == want, f"{what} at {name}", 60)
        wait_until(same(server, doc, ann, ben), f"both pages in step, {what}", 60)
        assert ann.page.evaluate("window.refused") == [] and ben.page.evaluate("window.refused") == [], what

    everywhere([n, n, 2 * n, 0], "the notes")
    ann.page.keyboard.press("ControlOrMeta+z")
    everywhere([0, 0, 0, 0], "undone")
    ann.page.keyboard.press("ControlOrMeta+Shift+z")
    everywhere([n, n, 2 * n, 0], "redone")
    ann.page.evaluate("tpwc.clients.get('c0').view.setMode('suggest')")
    ann.page.keyboard.press("ControlOrMeta+a")
    ann.page.keyboard.press("Delete")
    ben.js("(c.view.focus(), c.view.setCaret(c.view.notes.index.readNow().entries.findLast((e) => e.note).end))")
    ben.page.keyboard.type(" and Ben")
    everywhere([n, n, 2 * n, n], "suggested to go")
    assert ann.js("c.editor.textContent(0, c.editor.len()).includes('more and Ben')")
    assert not ann.errors and not ben.errors, (ann.errors, ben.errors)


def everyone_gets_the_page_setup(ctx, server, _shots):
    """All of it at its longest, on a block that is full of a host's own
    attributes, with hundreds of blocks pasted that say they have one, two who
    change it at once, and one who deletes the text it is on meanwhile."""
    doc = f"pages{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ben = DomPage(ctx, server, doc, "Ben", 12)
    for at in (ann, ben):
        refusals(at)
        at.page.evaluate("(async () => { window.treapwriter = await import('/src/index.js'); })()")
    setup = "treapwriter.getPageSetup(c.view)"
    change = "treapwriter.setPageSetup(c.view, arg)"

    def in_step(what):
        wait_until(same(server, doc, ann, ben), f"both pages in step, {what}", 60)
        assert ann.js(setup) == ben.js(setup), what
        assert ann.page.evaluate("window.refused") == [] and ben.page.evaluate("window.refused") == [], what

    ann.js("(c.view.focus(), c.view.setCaret(1))")
    paste(ann, "".join(f'<p data-x-tpw-page-size="A3" data-x-tpw-page-hl="no">line {i}</p>' for i in range(600)))
    in_step("the pasted text")
    assert ann.js("Object.keys(c.editor.pageSetup())") == []
    ann.js("Array.from({ length: 64 }, (_, i) => c.editor.setBlockAttrAt(0, `x-host-${i}`, 'v', 11, 0)) && c.view.refresh()")
    ann.js("c.view.notifyChange()")
    long = dict(left="\u00e9" * 128, center="\u00e9" * 128, right="\u00e9" * 128)
    lines = dict(header=long, footer=long, firstHeader=long, firstFooter=long)
    paper = dict(paper=dict(width=200, height=300), landscape=True, differentFirst=True, firstNumber=9, margins=dict(left=50))
    assert ann.js(change, {**paper, **lines})
    in_step("all of it")
    assert len(ben.js("Object.keys(c.editor.pageSetup())")) == 17
    for i in range(20):
        ann.js(change, dict(margins=dict(left=20 + i), header=dict(left=f"Ann {i}")))
        ben.js(change, dict(paper="A5" if i % 2 else "Letter", header=dict(right=f"Ben {i}")))
    in_step("two at once")
    got = ann.js(setup)
    assert [got["paper"], got["margins"]["left"], got["header"]["left"], got["header"]["right"]] == ["A5", 39, "Ann 19", "Ben 19"], got
    ann.js("c.view.focus()")
    ann.page.keyboard.press("ControlOrMeta+a")
    ann.page.keyboard.press("Delete")
    ben.js(change, dict(footer=dict(center="{page}")))
    in_step("the text deleted")
    assert ann.js(setup)["footer"]["center"] == "{page}" and ann.js(setup)["header"]["left"] == "Ann 19"
    ann.page.keyboard.press("ControlOrMeta+z")
    in_step("the text back")
    late = DomPage(ctx, server, doc, "Eve", 13)
    late.page.evaluate("(async () => { window.treapwriter = await import('/src/index.js'); })()")
    wait_until(lambda: late.js(setup) == ann.js(setup), "the setup at one who came later")
    assert not ann.errors and not ben.errors and not late.errors, (ann.errors, ben.errors, late.errors)


def a_long_pasted_document_keeps_its_links(ctx, server, _shots):
    """Each heading that is linked to has an attribute key of its own, and the
    server limits how many of those one block may have."""
    doc = f"places{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ben = DomPage(ctx, server, doc, "Ben", 12)
    n = 200
    html = "".join(f'<p><a href="#s{i}">to {i}</a></p><h2 id="s{i}">Section {i}</h2><p>words</p>' for i in range(n))
    refusals(ann)
    ann.js("(c.view.focus(), c.view.setCaret(1))")
    paste(ann, html)
    named = """(() => {
      const all = c.editor.blocks(0, c.editor.blockCount());
      const keys = all.filter((b) => b.kind === 2).flatMap((b) => Object.keys(b.attrs ?? {}).filter((k) => k.startsWith('x-tpw-at-')));
      const links = all.flatMap((b) => b.spans.map((s) => s[3]?.link).filter(Boolean));
      return links.filter((l) => keys.includes('x-tpw-at-' + l.slice(1))).length;
    })()"""
    assert ann.js(named) == n, ann.js(named)
    wait_until(lambda: ben.js(named) == n, "the links and headings at Ben")
    wait_until(same(server, doc, ann, ben), "both pages in step")
    assert ann.page.evaluate("window.refused") == []
    assert not ann.errors and not ben.errors, (ann.errors, ben.errors)


def going_back_to_a_version(ctx, server, _shots):
    """Hundreds of changes taken back at once while a peer types, without a
    connection, and with a document of some megabytes on either side."""
    doc = f"versions{int(time.time())}"
    ann = DomPage(ctx, server, doc, "Ann", 11)
    ben = DomPage(ctx, server, doc, "Ben", 12)
    for at in (ann, ben):
        refusals(at)
    in_step = lambda what, timeout=20: (
        wait_until(same(server, doc, ann, ben), what, timeout),
        [assert_none(at.page.evaluate("window.refused"), what) for at in (ann, ben)],
    )

    def assert_none(refused, what):
        assert refused == [], (what, refused)

    n = 400
    row = lambda i: f"<tr><td><p>cell {i}</p></td><td><p>of {i % 7}</p></td></tr>"
    html = "".join(
        f'<h2 id="s{i}">Section {i}</h2><p>Some words <b>about {i}</b> and a note<sup><a href="#n{i}" id="r{i}" role="doc-noteref">{i}</a></sup></p>'
        f'<p><a href="#s{i}">to {i}</a></p>' + (f"<table>{row(i)}{row(i + 1)}</table>" if i % 4 == 0 else "")
        for i in range(n)
    )
    notes = "".join(f'<li id="n{i}"><p>says {i}</p></li>' for i in range(n))
    ann.js("(c.view.focus(), c.view.setCaret(1))")
    paste(ann, f'{html}<section role="doc-endnotes"><ol>{notes}</ol></section>')
    in_step("the text")
    def first_difference(got, want, what):
        got, want = json.loads(got), json.loads(want)
        for i, (a, b) in enumerate(zip(got, want)):
            assert a == b, (what, i, a, b)
        assert len(got) == len(want), what

    # What shows of the document: its text, formats and attributes.
    look = """(() => {
      const { blocks } = c.editor.toJSON();
      const sorted = (attrs) => Object.entries(attrs ?? {}).filter(([, value]) => value).sort();
      return JSON.stringify(blocks.map((b) => [b.kind, b.depth, sorted(b.attrs), b.runs.map((r) => [r.text, r.marks, sorted(r.attrs)])]));
    })()"""
    was = ann.js(look)
    for at in (ann, ben):
        at.page.evaluate("(async () => { const c = tpwc.clients.get('c0'); window.first = await c.versions.save('First'); })()")
    # A word in each second section, another kind for some, and some gone with
    # their tables and notes.
    ann.js("""c.view.command((ctx) => {
      const { editor } = ctx;
      const all = editor.blocks(0, editor.blockCount());
      for (let i = all.length - 1; i >= 0; i--) {
        const b = all[i];
        if (b.kind === 11 && i % 3 === 0) editor.putBlocks(i, i + 11, { v: 1, blocks: [] }, 11, ctx.now());
        else if (b.depth || b.kind > 10) continue;
        else if (i % 5 === 0) editor.putBlocks(i, i + 1, { v: 1, blocks: [] }, 11, ctx.now());
        else if (i % 2) editor.applyEdit(b.pos + 2, b.pos + 4, 'changed', 11, ctx.now());
        else if (i % 4 === 0) editor.setBlockKind(b.pos, b.pos, 9, 11, ctx.now());
      }
      editor.setBlockAttrAt(0, 'x-tpw-page-size', 'A5', 11, ctx.now());
      return { anchor: 1 };
    })""")
    in_step("the changes")
    changed = ann.js(look)
    back = "(async () => { const { versions } = tpwc.clients.get('c0'); return (await versions.show(window.first)) && (await versions.restore()); })()"
    assert ann.page.evaluate(back) is True
    in_step("the version")
    first_difference(ann.js(look), was, "the version")
    ann.js("c.view.focus()")
    ann.page.keyboard.press("ControlOrMeta+z")
    in_step("undone")
    first_difference(ann.js(look), changed, "what it was before")

    # Both at the same moment, and Ben writes on after it: the version is there
    # once, with his words, and it is Ann's to take back.
    for at in (ann, ben):
        at.js("c.transport.setOffline(true)")
        assert at.page.evaluate(back) is True
    ben.js("(c.view.focus(), c.view.setCaret(c.editor.len() - 1))")
    ben.page.keyboard.type(" Ben after it.")
    for at in (ann, ben):
        at.js("c.transport.setOffline(false)")
    in_step("both went back")
    assert ben.text().count(" Ben after it.") == 1
    # His words are a run of their own, as they are another author's.
    without_his = lambda: ann.js(look).replace(',[" Ben after it.",0,[]]', "")
    first_difference(without_his(), was, "the version once")
    ann.js("c.view.focus()")
    ann.page.keyboard.press("ControlOrMeta+z")
    in_step("the one of both undone")
    first_difference(without_his(), changed, "what it was before both")

    # Both at the same moment once more, while a third one writes in a line that
    # goes. Each of the two gives those letters a paragraph again, as its own
    # author, and everybody has to end with the same ones.
    ann.type_at_start("A line that goes")
    ann.page.keyboard.press("Enter")
    cal = DomPage(ctx, server, doc, "Cal", 13)
    refusals(cal)
    wait_until(same(server, doc, ann, ben, cal), "the line that goes")
    for at in (ann, ben):
        at.js("c.transport.setOffline(true)")
        assert at.page.evaluate(back) is True
    cal.js("""(() => {
      const at = c.editor.blocks(0, 1)[0].pos + 3;
      c.editor.applyEdit(at, at, '<cal>', 13, Date.now());
      c.view.refresh();
      c.view.notifyChange();
    })()""")
    wait_until(cal.quiet, "Cal's letters at the server")
    for at in (ann, ben):
        at.js("c.transport.setOffline(false)")
        wait_until(at.quiet, "one of the two is heard")
    wait_until(same(server, doc, ann, ben, cal), "both went back beside a third")
    for at in (ann, ben, cal):
        assert_none(at.page.evaluate("window.refused"), "both went back beside a third")
    blocks = json.loads(ann.js(look))
    hers = [i for i, b in enumerate(blocks) if any("<cal>" in run[0] for run in b[3])]
    assert len(hers) == 1 and blocks[hers[0]][3][0][0] == "<cal>", [blocks[i] for i in hers]
    # An empty paragraph can stay beside hers, which is a known fault.
    rest = [b for i, b in enumerate(blocks) if i != hers[0] and (b[3] or abs(i - hers[0]) > 1)]
    first_difference(json.dumps(rest), was, "the version once, beside a third one's letters")
    assert not cal.errors, cal.errors
    cal.page.close()

    # Without a connection, while Ben writes in what goes and in what stays.
    ann.js("c.transport.setOffline(true)")
    assert ann.page.evaluate(back) is True
    ben.js("""(() => {
      const all = c.editor.blocks(0, c.editor.blockCount()).filter((b) => b.kind < 11);
      for (let i = all.length - 1; i > 0; i -= 9) c.editor.applyEdit(all[i].pos + 1, all[i].pos + 1, `<${i}>`, 12, Date.now());
      c.view.refresh();
      c.view.notifyChange();
      window.wrote = all.map((_, i) => i).filter((i) => i && (all.length - 1 - i) % 9 === 0).map((i) => `<${i}>`);
    })()""")
    wait_until(ben.quiet, "Ben's words at the server")
    ann.js("c.transport.setOffline(false)")
    in_step("both")
    text = ann.text()
    missing = [w for w in ben.page.evaluate("window.wrote") if w not in text]
    assert not missing, (len(missing), missing[:5])

    # From a few megabytes to others.
    fill = """(async (word) => {
      const c = tpwc.clients.get('c0');
      const text = Array.from({ length: 24000 }, (_, i) => ({ kind: 0, depth: 0, attrs: {}, runs: [{ text: `${word} ${i} ` + `${word}${i % 91} `.repeat(16), marks: 0, attrs: {}, author: 11 }] }));
      c.view.command((ctx) => (ctx.editor.putBlocks(0, ctx.editor.blockCount(), { v: 1, blocks: text }, 11, ctx.now()), { anchor: 1 }));
      return c.versions.save(word);
    })"""
    ann.page.evaluate(f"(async () => {{ window.first = await {fill}('alpha'); }})()")
    in_step("the long one", 90)
    was = ann.js("c.editor.textContent(0, c.editor.len())")
    ann.page.evaluate(f"(async () => {{ await {fill}('omega'); }})()")
    in_step("another long one", 90)
    assert ann.page.evaluate(back) is True
    in_step("the long version", 90)
    assert ben.text() == was
    assert not ann.errors and not ben.errors, (ann.errors, ben.errors)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--shots", default=None)
    args = ap.parse_args()
    port = args.port or free_port()
    data = tempfile.mkdtemp(prefix="treapwriter-e2e-")
    # Each scenario with what the server stores its documents in, if anything.
    scenarios = [
        (typing_and_reconnects, data),
        (comments_are_shared_and_kept, data),
        (a_long_pasted_document_keeps_its_links, data),
        (hundreds_of_pasted_footnotes_reach_everyone, data),
        (everyone_gets_the_page_setup, data),
        (going_back_to_a_version, data),
        (closing_with_unsent_work_asks_first, data),
        (a_page_that_closes_takes_its_upload_with_it, data),
        (an_emptied_server_offers_the_copies, None),
        (a_comment_only_one_page_has_survives_the_restore, None),
        (the_canvas_page_offers_its_copy_too, None),
    ]
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            for scenario, stored in scenarios:
                ctx = browser.new_context(viewport={"width": 1200, "height": 700})
                with server_on(port, stored) as server:
                    scenario(ctx, server, args.shots)
                    ctx.close()
                print(f"ok  {scenario.__name__}")
            browser.close()
    finally:
        shutil.rmtree(data, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except AssertionError:
        import traceback

        traceback.print_exc()
        print("e2e collab-ws: FAILED", file=sys.stderr)
        sys.exit(1)
