"""The part of Playwright's Page the browser tests use, over an installed
Firefox.

Playwright drives only a Firefox it has patched and downloaded. This one
drives the Firefox in /Applications through its own remote protocol
(WebDriver BiDi), with firefox-bridge.mjs carrying the socket, so every
test_*.py runs in both browsers unchanged. Keys, the mouse and the wheel go
through input.performActions and so arrive as trusted events.

What BiDi cannot do raises Unsupported, which the harness reports as a skip.
"""
import base64
import fnmatch
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace

BINARY = os.environ.get('TPW_FIREFOX', '/Applications/Firefox.app/Contents/MacOS/firefox')
HERE = os.path.dirname(os.path.abspath(__file__))

# Two clicks closer than this count as a double click. Playwright's Chrome is
# told the count with each click, so the tests do not wait between clicks.
CLICK_GAP = 0.55

KEYS = {
    'Backspace': '\ue003', 'Tab': '\ue004', 'Enter': '\ue006', 'Shift': '\ue008', 'Control': '\ue009', 'Alt': '\ue00a',
    'Escape': '\ue00c', 'Space': ' ', 'PageUp': '\ue00e', 'PageDown': '\ue00f', 'End': '\ue010', 'Home': '\ue011',
    'ArrowLeft': '\ue012', 'ArrowUp': '\ue013', 'ArrowRight': '\ue014', 'ArrowDown': '\ue015', 'Insert': '\ue016',
    'Delete': '\ue017', 'Meta': '\ue03d', 'F3': '\ue033', 'F10': '\ue03a', 'F12': '\ue03c', 'Backslash': '\\', 'BracketLeft': '[', 'BracketRight': ']',
    'Comma': ',', 'Period': '.', 'Slash': '/', 'Minus': '-', 'Equal': '=', '\n': '\ue006', '\r': '\ue006', '\t': '\ue004',
}
SHIFTED = dict(zip("1234567890-=[]\\;',./`", '!@#$%^&*()_+{}|:"<>?~'))
# macOS turns these into editing commands before Firefox sees a key, which a
# key made inside Firefox misses.
COCOA = {'Control+k': 'cmd_deleteToEndOfLine'} if sys.platform == 'darwin' else {}
MODIFIERS = ('Shift', 'Control', 'Alt', 'Meta')

FIND = r"""
const find = (selector) => {
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  const text = (e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim();
  const smallest = (all, hit) => all.filter((e) => hit(e) && ![...e.children].some(hit));
  const css = (root, s) => {
    const m = /:(has-text|text-is)\((["'])(.*?)\2\)|:visible/.exec(s);
    if (!m) return [...root.querySelectorAll(s)];
    let found = css(root, s.slice(0, m.index) || '*');
    const want = m[3];
    if (m[1] === 'has-text') found = found.filter((e) => text(e).toLowerCase().includes(want.toLowerCase()));
    else if (m[1] === 'text-is') found = found.filter((e) => text(e) === want);
    else found = found.filter(visible);
    const rest = s.slice(m.index + m[0].length);
    if (!rest) return found;
    return [...new Set(found.flatMap((e) => (/^\s/.test(rest) ? css(e, `:scope${rest}`) : e.matches(`*${rest}`) ? [e] : [])))];
  };
  let found = [document];
  for (const part of selector.split(' >> ')) {
    if (part.startsWith('nth=')) {
      const n = Number(part.slice(4));
      found = found.slice(n, n === -1 ? undefined : n + 1);
    } else if (part.startsWith('text=')) {
      const raw = part.slice(5);
      const exact = /^(["']).*\1$/.test(raw);
      const want = exact ? raw.slice(1, -1) : raw.toLowerCase();
      const hit = (e) => (exact ? text(e) === want : text(e).toLowerCase().includes(want));
      found = found.flatMap((r) => smallest([...(r === document ? [] : [r]), ...r.querySelectorAll('*')], hit));
    } else found = [...new Set(found.flatMap((r) => css(r, part)))];
  }
  return found;
};
const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
"""


# Firefox gives an event a script makes an empty DataTransfer in place of the
# one in its init. The tests that build a paste or a drop need their own; a
# real one, from a key or the mouse, does not come through here.
KEEP_TRANSFER = """() => {
  for (const [name, field] of [['ClipboardEvent', 'clipboardData'], ['DragEvent', 'dataTransfer']]) {
    window[name] = new Proxy(window[name], { construct(Event, [type, init]) {
      const event = new Event(type, init);
      if (init?.[field]) Object.defineProperty(event, field, { value: init[field] });
      return event;
    } });
  }
}"""


# A drag driven over BiDi sends dragstart, dragenter and dragover as a hand
# would, but every dragover carries the middle of the window in place of the
# pointer, and the button's release ends the drag with neither drop nor
# dragend. This keeps what is needed to send those three in its place.
WATCH_DRAG = """() => {
  addEventListener('dragstart', (e) => {
    if (!e.isTrusted || e.defaultPrevented) return;
    const data = new DataTransfer();
    for (const type of e.dataTransfer.types) data.setData(type, e.dataTransfer.getData(type));
    window.__drag = { data, source: e.composedPath()[0], over: null };
  });
  addEventListener('dragover', (e) => {
    if (window.__drag && !e.isTrusted) window.__drag.over = { taken: e.defaultPrevented, effect: e.dataTransfer.dropEffect };
  });
  // Nothing here can look into a closed shadow root.
  const under = (x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) el = el.shadowRoot.elementFromPoint(x, y);
    return el;
  };
  window.__overDrag = (x, y, keys) => {
    const { data } = window.__drag;
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, ...keys, dataTransfer: data });
    data.dropEffect = 'none';
    under(x, y)?.dispatchEvent(over);
  };
  window.__endDrag = (x, y, keys) => {
    const { data, source, over } = window.__drag;
    window.__drag = null;
    const at = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, ...keys };
    if (over?.taken && over.effect !== 'none') {
      const drop = new DragEvent('drop', { ...at, dataTransfer: data });
      data.dropEffect = over.effect;
      under(x, y)?.dispatchEvent(drop);
    }
    if (source.isConnected) source.dispatchEvent(new DragEvent('dragend', { ...at, dataTransfer: data }));
  };
}"""


class Unsupported(Exception):
    """The test needs something WebDriver BiDi has no way to do."""


class Bidi:
    """One Firefox process on a temporary profile, spoken to over the bridge."""

    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix='tpw-firefox-')
        profile = os.path.join(self.dir, 'profile')
        os.mkdir(profile)
        with open(os.path.join(profile, 'user.js'), 'w') as f:
            f.write('user_pref("app.update.auto", false);\nuser_pref("app.update.background.enabled", false);\n')
        self.proc = subprocess.Popen(['node', os.path.join(HERE, 'firefox-bridge.mjs'), BINARY, profile],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.lines = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()
        self.next = 0
        self.listeners = []
        assert self.lines.get(timeout=60).get('type') == 'ready'
        self.send('session.new', {'capabilities': {'alwaysMatch': {'unhandledPromptBehavior': {'default': 'dismiss'}}}})
        self.send('session.subscribe', {'events': ['log.entryAdded', 'network.beforeRequestSent', 'browsingContext.contextCreated',
                                                   'browsingContext.contextDestroyed', 'browsingContext.downloadWillBegin',
                                                   'browsingContext.downloadEnd', 'input.fileDialogOpened']})
        for script in (KEEP_TRANSFER, WATCH_DRAG):
            self.send('script.addPreloadScript', {'functionDeclaration': script})
        self.chrome = self.send('browsingContext.getTree', {'moz:scope': 'chrome'})['contexts'][0]['context']

    def _read(self):
        for line in self.proc.stdout:
            self.lines.put(json.loads(line))
        self.lines.put(None)

    def _event(self, msg):
        for fn in list(self.listeners):
            fn(msg['method'], msg['params'])

    def send(self, method, params, timeout=90):
        self.next += 1
        mine = self.next
        self.proc.stdin.write(json.dumps({'id': mine, 'method': method, 'params': params}) + '\n')
        self.proc.stdin.flush()
        end = time.time() + timeout
        while True:
            try:
                msg = self.lines.get(timeout=max(0.01, end - time.time()))
            except queue.Empty:
                raise TimeoutError(f'{method} took over {timeout} s') from None
            if msg is None:
                raise RuntimeError('Firefox ended')
            if msg.get('type') == 'event':
                self._event(msg)
            elif msg.get('id') == mine:
                if msg['type'] == 'error':
                    raise RuntimeError(f"{method}: {msg['error']}: {msg['message']}")
                return msg['result']

    def drain(self, seconds=0):
        end = time.time() + seconds
        while True:
            try:
                msg = self.lines.get(timeout=max(0.001, end - time.time()))
            except queue.Empty:
                return
            if msg and msg.get('type') == 'event':
                self._event(msg)

    def in_chrome(self, body):
        r = self.send('script.evaluate', {'expression': f'(() => {{ {body} }})()', 'target': {'context': self.chrome}, 'awaitPromise': True})
        if r['type'] == 'exception':
            raise RuntimeError(r['exceptionDetails']['text'])

    def close(self):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.proc.terminate()
            self.proc.wait()
        shutil.rmtree(self.dir, ignore_errors=True)


class Keyboard:
    def __init__(self, page):
        self.page = page
        self.held = set()

    def _act(self, steps):
        if self.page.composing:
            raise Unsupported('Firefox takes no key of its own while text is composed')
        self.page.act({'type': 'key', 'id': 'keys', 'actions': steps})

    def _value(self, key):
        if key.startswith('Key') and len(key) == 4:
            key = key[3].lower()
        if len(key) == 1 and 'Shift' in self.held:
            key = SHIFTED.get(key, key.upper())
        value = KEYS.get(key, key)
        if value == 'ContextMenu':
            raise Unsupported('WebDriver has no code for the ContextMenu key')
        if len(value) > 1 and value.isascii():
            raise ValueError(f'no key called {key}')
        return value

    def down(self, key):
        value = self._value(key)
        if key in MODIFIERS:
            self.held.add(key)
        self._act([{'type': 'keyDown', 'value': value}])

    def up(self, key):
        value = self._value(key)
        self.held.discard(key)
        self._act([{'type': 'keyUp', 'value': value}])

    def press(self, combo, delay=0):
        *mods, key = combo[:-2].split('+') + ['+'] if combo.endswith('++') else combo.split('+')
        before = set(self.held)
        steps = [{'type': 'keyDown', 'value': KEYS[m]} for m in mods]
        self.held |= set(mods)
        value = self._value(key)
        steps += [{'type': 'keyDown', 'value': value}, {'type': 'keyUp', 'value': value}]
        steps += [{'type': 'keyUp', 'value': KEYS[m]} for m in reversed(mods)]
        self.held = before
        self._act(steps)
        if combo in COCOA:
            self.page.bidi.in_chrome(f"gBrowser.selectedBrowser.messageManager.loadFrameScript('data:,docShell.doCommand(%22{COCOA[combo]}%22)', false);")
            self.page.wait_for_timeout(100)

    def type(self, text, delay=0):
        steps = []
        for ch in text:
            value = KEYS.get(ch, ch)
            steps += [{'type': 'keyDown', 'value': value}, {'type': 'keyUp', 'value': value}]
            if delay:
                steps.append({'type': 'pause', 'duration': int(delay)})
        for i in range(0, len(steps), 300):
            self._act(steps[i:i + 300])

    def insert_text(self, text):
        raise Unsupported('BiDi has no way to insert text without keys')


class Mouse:
    def __init__(self, page):
        self.page = page
        self.at = (0, 0)
        self.clicked = 0

    def _act(self, steps):
        self.page.act({'type': 'pointer', 'id': 'mouse', 'parameters': {'pointerType': 'mouse'}, 'actions': steps})

    def _move(self, x, y):
        # WebDriver refuses a point outside the page.
        size = self.page.size
        x, y = max(0, min(x, size['width'] - 1)), max(0, min(y, size['height'] - 1))
        self.at = (x, y)
        return {'type': 'pointerMove', 'x': x, 'y': y, 'duration': 0}

    def move(self, x, y, steps=1):
        x0, y0 = self.at
        self._act([self._move(x0 + (x - x0) * k / steps, y0 + (y - y0) * k / steps) for k in range(1, steps + 1)])
        self._drag('__overDrag')

    def _drag(self, then):
        held = self.page.keyboard.held
        self.page.evaluate(f'(a) => {{ if (window.__drag) window.{then}(...a); }}', [*self.at, {
            'altKey': 'Alt' in held, 'ctrlKey': 'Control' in held, 'shiftKey': 'Shift' in held, 'metaKey': 'Meta' in held}])

    def _button(self, name):
        return {'left': 0, 'middle': 1, 'right': 2}[name]

    def down(self, button='left', click_count=1):
        if click_count == 1:
            self._settle()
        self._act([{'type': 'pointerDown', 'button': self._button(button)}])

    def up(self, button='left', click_count=1):
        self._act([{'type': 'pointerUp', 'button': self._button(button)}])
        self._drag('__endDrag')
        self.clicked = time.time()

    def _settle(self):
        left = CLICK_GAP - (time.time() - self.clicked)
        if left > 0:
            self.page.bidi.drain(left)

    def click(self, x, y, button='left', click_count=1, delay=0):
        self._settle()
        b = self._button(button)
        self._act([self._move(x, y)] + [{'type': t, 'button': b} for _ in range(click_count) for t in ('pointerDown', 'pointerUp')])
        self.clicked = time.time()
        if button == 'right':
            # Firefox's own menu, where the page left it, would take what is typed next.
            self.page.bidi.in_chrome("document.getElementById('contentAreaContextMenu').hidePopup();")

    def dblclick(self, x, y):
        self.click(x, y, click_count=2)

    def wheel(self, dx, dy):
        x, y = self.at
        self.page.act({'type': 'wheel', 'id': 'wheel', 'actions': [
            {'type': 'scroll', 'x': int(x), 'y': int(y), 'deltaX': int(dx), 'deltaY': int(dy)}]})


class Locator:
    def __init__(self, page, selector):
        self.page = page
        self.selector = selector

    def locator(self, selector):
        return Locator(self.page, f'{self.selector} >> {selector}')

    def nth(self, n):
        return Locator(self.page, f'{self.selector} >> nth={n}')

    @property
    def first(self):
        return self.nth(0)

    @property
    def last(self):
        return self.nth(-1)

    def count(self):
        return self.page.evaluate(f'(s) => {{ {FIND} return find(s).length; }}', self.selector)

    def is_disabled(self):
        return self.on('return { is: !!e.disabled };')['is']

    def screenshot(self, caret=None):
        at = self.on('const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };')
        r = self.page.bidi.send('browsingContext.captureScreenshot', {'context': self.page.id, 'clip': {'type': 'box', **at}})
        return base64.b64decode(r['data'])

    def on(self, body, arg=None, timeout=30000):
        """Runs `body` with `e` as the first match, waiting for there to be one."""
        r = self.page.poll(f'(a) => {{ {FIND} const e = find(a.s)[0], arg = a.arg; if (!e) return null; return {{ e: 1, v: (() => {{ {body} }})() }}; }}',
                           {'s': self.selector, 'arg': arg}, timeout, f'no {self.selector}')
        return r.get('v')

    def bounding_box(self):
        return self.on('const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };')

    def get_attribute(self, name):
        return self.on('return e.getAttribute(arg);', name)

    def inner_text(self):
        return self.on('return e.innerText;')

    def input_value(self):
        return self.on('return e.value;')

    def is_visible(self):
        return self.page.evaluate(f'(s) => {{ {FIND} const e = find(s)[0]; return !!e && visible(e); }}', self.selector)

    def is_hidden(self):
        return not self.is_visible()

    def scroll_into_view_if_needed(self):
        self.on("const r = e.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) e.scrollIntoView({ block: 'center' });")

    def focus(self):
        self.on('e.focus();')

    def evaluate(self, fn, arg=None):
        return self.on(f'return ({fn})(e, arg);', arg)

    def click(self, button='left', position=None, modifiers=(), click_count=1, timeout=30000):
        # As Playwright does: in view, at rest, enabled, and the thing a click there lands on.
        p = self.page.poll(f'''async (a) => {{ {FIND}
          const e = find(a.s)[0];
          if (!e || !visible(e) || e.disabled) return null;
          let r = e.getBoundingClientRect();
          if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) e.scrollIntoView({{ block: 'center', inline: 'nearest' }});
          // The first line of a wrapped inline, whose box as a whole may have nothing at its centre.
          r = e.getBoundingClientRect();
          await new Promise((next) => requestAnimationFrame(() => requestAnimationFrame(next)));
          const now = e.getBoundingClientRect();
          if (now.x !== r.x || now.y !== r.y) return null;
          const c = e.getClientRects()[0] ?? r;
          const x = a.at ? r.x + a.at.x : c.x + c.width / 2, y = a.at ? r.y + a.at.y : c.y + c.height / 2;
          const hit = document.elementFromPoint(x, y);
          return hit && (e.contains(hit) || hit.contains(e) && hit.closest('label')) ? {{ x, y }} : null;
        }}''', {'s': self.selector, 'at': position}, timeout, f'cannot click {self.selector}')
        for m in modifiers:
            self.page.keyboard.down(m)
        self.page.mouse.click(p['x'], p['y'], button=button, click_count=click_count)
        for m in modifiers:
            self.page.keyboard.up(m)

    def fill(self, value):
        self.on('''e.focus();
          if (e.isContentEditable) { document.getSelection().selectAllChildren(e); document.execCommand('insertText', false, arg); return; }
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, arg);
          e.dispatchEvent(new Event('input', { bubbles: true }));''', value)

    def press(self, key):
        self.focus()
        self.page.keyboard.press(key)

    def select_option(self, value=None, label=None):
        self.on('''const o = [...e.options].find((o) => (arg.label === null ? o.value === arg.value || o.label === arg.value : o.label === arg.label));
          if (!o) throw new Error('no such option');
          e.focus(); e.value = o.value;
          e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));''',
                {'value': value, 'label': label})


class Expect:
    """`with page.expect_x() as info:`, then info.value. `look` returns what
    was waited for once it has come."""

    def __init__(self, page, look):
        self.page, self.look = page, look

    def __enter__(self):
        return self

    def __exit__(self, *failed):
        pass

    @property
    def value(self):
        end = time.time() + 30
        while not self.look():
            if time.time() > end:
                raise TimeoutError('it never came')
            self.page.bidi.drain(0.02)
        return self.look()


class Page:
    def __init__(self, context, cid):
        self.context, self.bidi, self.id = context, context.bidi, cid
        self.keyboard, self.mouse = Keyboard(self), Mouse(self)
        self.handlers = {}
        self.composing = False
        self.size = context.viewport
        self.bidi.listeners.append(self._event)

    def _event(self, method, p):
        source = p.get('source') or {}
        if (p.get('context') or source.get('context')) != self.id:
            return
        if method == 'log.entryAdded':
            if p['type'] == 'javascript' and p['level'] == 'error':
                self._tell('pageerror', p['text'])
            elif p['type'] == 'console':
                self._tell('console', SimpleNamespace(type=p['level'], text=p['text']))
        elif method == 'network.beforeRequestSent':
            self._tell('request', SimpleNamespace(url=p['request']['url']))

    def _tell(self, name, value):
        for fn in self.handlers.get(name, []):
            fn(value)

    def on(self, name, fn):
        self.handlers.setdefault(name, []).append(fn)

    def act(self, source):
        self.bidi.send('input.performActions', {'context': self.id, 'actions': [source]})

    def goto(self, url):
        self.bidi.send('browsingContext.navigate', {'context': self.id, 'url': url, 'wait': 'complete'})

    def add_init_script(self, source):
        """Runs `source` in every page this one loads, before the page's own."""
        declaration = f'() => {{ {source} }}'
        self.bidi.send('script.addPreloadScript', {'functionDeclaration': declaration, 'contexts': [self.id]})

    @property
    def url(self):
        return self.evaluate('location.href')

    def wait_for_url(self, url, timeout=30000):
        end = time.time() + timeout / 1000
        while not fnmatch.fnmatch(self.url, url):
            if time.time() > end:
                raise TimeoutError(f'never reached {url}')
            self.bidi.drain(0.02)

    def set_content(self, html):
        self.evaluate('(h) => { document.open(); document.write(h); document.close(); }', html)

    def evaluate(self, expr, arg=None):
        r = self.bidi.send('script.callFunction', {
            'functionDeclaration': '''async (source, arg) => {
              let value;
              try { value = (0, eval)(`(${source}\n)`); } catch (e) { if (!(e instanceof SyntaxError)) throw e; value = (0, eval)(source); }
              if (typeof value === 'function') value = value(JSON.parse(arg));
              value = await value;
              if (value instanceof Node || value === window) return undefined;
              return JSON.stringify(value, (_, v) => (v instanceof Node ? undefined : v));
            }''',
            'arguments': [{'type': 'string', 'value': expr}, {'type': 'string', 'value': json.dumps(arg)}],
            'target': {'context': self.id}, 'awaitPromise': True})
        if r['type'] == 'exception':
            raise RuntimeError(r['exceptionDetails']['text'])
        return json.loads(r['result']['value']) if r['result']['type'] == 'string' else None

    def poll(self, fn, arg, timeout, why):
        end = time.time() + timeout / 1000
        while True:
            try:
                got = self.evaluate(fn, arg)
            except RuntimeError as e:
                # A page on its way out takes its realm with it.
                if 'no such frame' not in str(e) and 'AbortError' not in str(e):
                    raise
                got = None
            if got:
                return got
            if time.time() > end:
                raise TimeoutError(f'{why} in {timeout} ms')
            self.bidi.drain(0.02)

    def wait_for_function(self, expr, arg=None, timeout=30000):
        # What is true may be an element or a module, which do not travel.
        got = self.poll(f"""async (arg) => {{
          let value = (0, eval)({json.dumps('(' + expr + ')')});
          if (typeof value === 'function') value = value(arg);
          value = await value;
          if (!value) return null;
          try {{ return {{ value: JSON.parse(JSON.stringify(value)) }}; }} catch {{ return {{ value: null }}; }}
        }}""", arg, timeout, f'not true: {expr}')
        return SimpleNamespace(json_value=lambda: got['value'])

    def wait_for_selector(self, selector, state='visible', timeout=30000):
        test = {'visible': '!!e && visible(e)', 'attached': '!!e', 'hidden': '!e || !visible(e)', 'detached': '!e'}[state]
        self.poll(f'(s) => {{ {FIND} const e = find(s)[0]; return {test}; }}', selector, timeout, f'{selector} not {state}')
        return self.locator(selector)

    def wait_for_timeout(self, ms):
        self.bidi.drain(ms / 1000)

    def locator(self, selector, has_text=None):
        return Locator(self, f'{selector}:has-text("{has_text}")' if has_text else selector)

    def click(self, selector, **how):
        self.locator(selector).click(**how)

    def fill(self, selector, value):
        self.locator(selector).fill(value)

    def press(self, selector, key):
        self.locator(selector).press(key)

    def focus(self, selector):
        self.locator(selector).focus()

    def is_visible(self, selector):
        return self.locator(selector).is_visible()

    def is_hidden(self, selector):
        return self.locator(selector).is_hidden()

    def inner_text(self, selector):
        return self.locator(selector).inner_text()

    def input_value(self, selector):
        return self.locator(selector).input_value()

    def get_attribute(self, selector, name):
        return self.locator(selector).get_attribute(name)

    def select_option(self, selector, value=None, label=None):
        self.locator(selector).select_option(value, label)

    def add_style_tag(self, content):
        self.evaluate("(css) => { document.head.append(Object.assign(document.createElement('style'), { textContent: css })); }", content)

    def set_viewport_size(self, size):
        self.size = size
        self.bidi.send('browsingContext.setViewport', {'context': self.id, 'viewport': size})

    def emulate_media(self, media=None, color_scheme=None):
        if color_scheme:
            self.bidi.send('emulation.setMediaFeaturesOverride', {'contexts': [self.id], 'features': {'prefers-color-scheme': color_scheme}})
        if media:
            # The browser's own switch, since BiDi has none for the medium.
            self.bidi.in_chrome('const { NavigableManager } = ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs");'
                                f"NavigableManager.getBrowsingContextById('{self.id}').top.mediumOverride = '{'' if media == 'screen' else media}';")

    def pdf(self, format=None, prefer_css_page_size=False, print_background=False):
        if prefer_css_page_size:
            return self._saved_as_pdf()
        size = {'page': {'width': 21.0, 'height': 29.7}} if format == 'A4' else {}
        r = self.bidi.send('browsingContext.print', {'context': self.id, 'background': print_background, **size})
        return base64.b64decode(r['data'])

    def _saved_as_pdf(self):
        """What the print dialog's "Save to PDF" makes, on the sheet the page asks for. BiDi prints on one it is told."""
        out = os.path.join(tempfile.mkdtemp(dir=self.bidi.dir), 'page.pdf')
        self.bidi.in_chrome(f'''
          const {{ NavigableManager }} = ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs");
          const s = Cc["@mozilla.org/gfx/printsettings-service;1"].getService(Ci.nsIPrintSettingsService).createNewPrintSettings();
          s.isInitializedFromPrinter = s.isInitializedFromPrefs = s.printSilent = true;
          s.outputFormat = Ci.nsIPrintSettings.kOutputFormatPDF;
          s.outputDestination = Ci.nsIPrintSettings.kOutputDestinationFile;
          s.toFileName = {json.dumps(out)};
          s.usePageRuleSizeAsPaperSize = s.honorPageRuleMargins = s.shrinkToFit = true;
          for (const at of ["Left", "Center", "Right"]) s["headerStr" + at] = s["footerStr" + at] = "";
          return NavigableManager.getBrowsingContextById({json.dumps(self.id)}).top.print(s);''')
        for _ in range(200):
            if os.path.exists(out):
                with open(out, 'rb') as f:
                    data = f.read()
                if b'%%EOF' in data[-64:]:
                    return data
            time.sleep(0.05)
        raise RuntimeError('Firefox wrote no PDF')

    def set_input_files(self, selector, files):
        r = self.bidi.send('browsingContext.locateNodes', {'context': self.id, 'locator': {'type': 'css', 'value': selector}, 'maxNodeCount': 1})
        self._give_files({'sharedId': r['nodes'][0]['sharedId']}, files)

    def _give_files(self, element, files):
        paths = []
        for f in files if isinstance(files, list) else [files]:
            # The page sees the file's name, so each goes in a folder of its own.
            paths.append(os.path.join(tempfile.mkdtemp(dir=self.bidi.dir), f['name']))
            with open(paths[-1], 'wb') as out:
                out.write(f['buffer'])
        self.bidi.send('input.setFiles', {'context': self.id, 'element': element, 'files': paths})

    def _expect(self, wanted, make):
        found = []

        def listener(method, p):
            if method == wanted:
                found.append(make(p))
                self.bidi.listeners.remove(listener)
        self.bidi.listeners.append(listener)
        return Expect(self, lambda: found and found[0])

    def expect_file_chooser(self):
        return self._expect('input.fileDialogOpened',
                            lambda p: SimpleNamespace(set_files=lambda files: self._give_files(p['element'], files)))

    def expect_download(self):
        self.bidi.send('browser.setDownloadBehavior', {'downloadBehavior': {
            'type': 'allowed', 'destinationFolder': tempfile.mkdtemp(dir=self.bidi.dir)}})
        return self._expect('browsingContext.downloadEnd',
                            lambda p: SimpleNamespace(path=lambda: p['filepath'], suggested_filename=os.path.basename(p['filepath'])))

    def route(self, pattern, handler):
        raise Unsupported('answering a request for the page is not wired up for Firefox')

    def bring_to_front(self):
        self.bidi.send('browsingContext.activate', {'context': self.id})

    def close(self):
        self.bidi.send('browsingContext.close', {'context': self.id})


class Ime:
    """The composition part of a Chrome DevTools session. BiDi has none, so
    this feeds Firefox's own text input processor, which sits where a system
    IME's calls arrive: everything from the widget to the page is the real path."""

    def __init__(self, page):
        self.page = page

    def _tip(self, body):
        self.page.bidi.in_chrome(f"""
          const tip = window.tpwTip ??= Cc['@mozilla.org/text-input-processor;1'].createInstance(Ci.nsITextInputProcessor);
          if (!tip.beginInputTransactionForTests(window)) throw new Error('no input transaction');
          {body}""")
        # Until the page has seen it: the browser passes input on as messages.
        self.page.evaluate('new Promise((r) => requestAnimationFrame(() => setTimeout(r)))')

    def send(self, method, params=None):
        text = json.dumps((params or {}).get('text', ''))
        if params and ('replacementStart' in params or 'commands' in params):
            raise Unsupported('the text input processor cannot name a range to replace or an edit command')
        if method == 'Input.imeSetComposition':
            self._tip(f"""const text = {text};
              if (!text) {{ if (tip.hasComposition) tip.cancelComposition(); return; }}
              tip.setPendingCompositionString(text);
              tip.appendClauseToPendingComposition(text.length, tip.ATTR_RAW_CLAUSE);
              tip.setCaretInPendingComposition({params.get('selectionEnd', 0)});
              tip.flushPendingComposition();""")
            self.page.composing = text != '""'
        elif method == 'Input.insertText':
            self._tip(f'tip.commitCompositionWith({text});')
            self.page.composing = False
        elif method == 'Input.dispatchKeyEvent' and params['windowsVirtualKeyCode'] == 229:
            self._tip("""const e = new KeyboardEvent('', { key: 'Process', code: '', keyCode: 229 });
              tip.keydown(e, tip.KEY_NON_PRINTABLE_KEY); tip.keyup(e, tip.KEY_NON_PRINTABLE_KEY);""")
        else:
            raise Unsupported(f'{method} is of the Chrome DevTools protocol')


class Context:
    def __init__(self, bidi, viewport):
        self.bidi, self.viewport = bidi, viewport
        self.user = bidi.send('browser.createUserContext', {})['userContext']
        self.pages = []
        bidi.listeners.append(self._event)

    def _event(self, method, p):
        if p.get('userContext') != self.user or p.get('parent'):
            return
        if method == 'browsingContext.contextCreated' and not any(q.id == p['context'] for q in self.pages):
            self.pages.append(Page(self, p['context']))
        elif method == 'browsingContext.contextDestroyed':
            for q in [q for q in self.pages if q.id == p['context']]:
                self.pages.remove(q)
                self.bidi.listeners.remove(q._event)

    def new_page(self):
        cid = self.bidi.send('browsingContext.create', {'type': 'tab', 'userContext': self.user, 'background': False})['context']
        page = next((q for q in self.pages if q.id == cid), None)
        if not page:
            page = Page(self, cid)
            self.pages.append(page)
        page.set_viewport_size(self.viewport)
        # As Playwright does, whatever the system is set to.
        page.emulate_media(color_scheme='light')
        return page

    def expect_page(self):
        before = list(self.pages)
        return Expect(self.pages[0], lambda: next((q for q in self.pages if q not in before), None))

    def new_cdp_session(self, page):
        return Ime(page)

    def close(self):
        for q in self.pages:
            if q.composing:
                # It belongs to the window, so the next page would inherit it.
                Ime(q).send('Input.imeSetComposition', {'text': ''})
        self.bidi.listeners.remove(self._event)
        for q in self.pages:
            self.bidi.listeners.remove(q._event)
        # Ends its tabs too.
        self.bidi.send('browser.removeUserContext', {'userContext': self.user})


class Browser:
    def __init__(self):
        self.bidi = Bidi()

    def new_context(self, viewport):
        return Context(self.bidi, viewport)

    def close(self):
        self.bidi.close()
