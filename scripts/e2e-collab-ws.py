#!/usr/bin/env python3
"""Two-page browser check of web/collab-ws.html against wordgard-server.

Needs the wasm build (./scripts/build-wasm.sh), the server binary
(cargo build -p wordgard-server) and Python Playwright with Chrome.

    python3 scripts/e2e-collab-ws.py [--port 8760] [--shots DIR]

Exits non-zero on the first failed check.
"""

import argparse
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
BIN = os.path.join(ROOT, "target", "debug", "wordgard-server")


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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--shots", default=None)
    args = ap.parse_args()
    port = args.port or free_port()
    data = tempfile.mkdtemp(prefix="wordgard-e2e-")
    server = subprocess.Popen(
        [BIN, "--port", str(port), "--web", os.path.join(ROOT, "web"), "--data", data],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        line = server.stdout.readline()
        assert "listening" in line, line
        base = f"http://127.0.0.1:{port}"
        doc = f"e2e{int(time.time())}"

        def server_doc():
            with urllib.request.urlopen(f"{base}/api/docs/{doc}") as r:
                return json.load(r)

        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            ctx = browser.new_context(viewport={"width": 1000, "height": 700})
            pages = []
            for name in ("Ada", "Lin"):
                page = ctx.new_page()
                errors = []
                page.on("pageerror", lambda e, errors=errors: errors.append(str(e)))
                page.goto(f"{base}/collab-ws.html?doc={doc}&name={name}")
                page.wait_for_function("window.wgTransport && window.wgTransport.joined && window.wgView")
                pages.append((page, errors))
            (a, a_err), (b, b_err) = pages

            def text(page):
                return page.evaluate("wgEditor.textContent(0, wgEditor.len())")

            def quiet_and_synced():
                hashes = []
                for page, _ in pages:
                    if not page.evaluate("wgTransport.isQuiescent()"):
                        return False
                    hashes.append(page.evaluate("[wgEditor.docHash(), wgEditor.collabVersion()]"))
                snap = server_doc()
                return all(h == [snap["hash"], snap["version"]] for h in hashes)

            # Ada types at the start of the first line; Lin sees it.
            a.click("#editor", position={"x": 20, "y": 14})
            a.keyboard.press("Home")
            a.keyboard.type("Hello from Ada. ")
            wait_until(lambda: "Hello from Ada." in text(b), "Ada's text at Lin")

            # Lin sees Ada's caret, drawn after Ada's text.
            caret = b.locator(".wg-remote-caret")
            wait_until(lambda: caret.count() == 1 and caret.first.is_visible(), "Ada's caret at Lin")
            label = b.locator(".wg-remote-caret-label").first.text_content()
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
            wait_until(lambda: b.evaluate("wgTransport.status") == "offline", "Lin offline")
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
            b.evaluate("wgTransport.ws.close()")
            b.keyboard.type(" after drop")
            wait_until(quiet_and_synced, "convergence after a dropped socket")
            assert "after drop" in text(a)

            state = (
                "({joined: wgTransport.joined, status: wgTransport.status, peers: wgTransport.peers.size,"
                " rs: wgTransport.ws && wgTransport.ws.readyState, timer: !!wgTransport.reconnectTimer})"
            )
            for page, _ in pages:
                try:
                    wait_until(
                        lambda: page.evaluate("wgTransport.joined && wgTransport.peers.size === 1"),
                        "each page joined and seeing the other",
                        timeout=5,
                    )
                except AssertionError:
                    print([pg.evaluate(state) for pg, _ in pages], file=sys.stderr)
                    raise
            badge = a.locator("#sync-badge")
            wait_until(lambda: badge.text_content() == "in sync with server", "sync badge")

            if args.shots:
                os.makedirs(args.shots, exist_ok=True)
                a.screenshot(path=os.path.join(args.shots, "ada.png"))
                b.screenshot(path=os.path.join(args.shots, "lin.png"))
            assert not a_err and not b_err, (a_err, b_err)
            browser.close()
        print(f"e2e collab-ws: ok (doc {doc}, server v{server_doc()['version']})")
    finally:
        server.terminate()
        server.wait(timeout=5)
        shutil.rmtree(data, ignore_errors=True)


if __name__ == "__main__":
    try:
        main()
    except AssertionError:
        import traceback

        traceback.print_exc()
        print("e2e collab-ws: FAILED", file=sys.stderr)
        sys.exit(1)
