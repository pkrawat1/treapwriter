"""People at work on a report, for the tests of a long session.

A Worker drives one page through real keys, one task of a working day at a
time. Every sentence it writes holds words that occur nowhere else, and the
Desk that people share keeps count of them, so at the end it can say of each
word whether it is there as often as somebody left it there.

test_long_session.py runs a short day and scripts/long-session.py a long one.
"""
import random

from harness import MOD
from test_images import png

WORDS = ('the report shows that our schools need more time for reading and every teacher asked for '
         'smaller groups while costs in the north stay level with last year so we suggest a second '
         'visit before spring when most pupils have settled into work').split()

# How much of the typing is timed.
TIMED = 0.15

# Both pages the workers use: dom.html has one editor in `tpw`, and
# dom-collab.html a list of clients, whose view changes when it reloads.
SETUP = """() => {
  window.me = () => {
    if (window.tpw) return { view: tpw.view, comments: tpw.comments, suggestions: tpw.suggestions, find: tpw.find };
    const c = [...tpwc.clients.values()][window.wdClient ?? 0];
    return { view: c.view, comments: c.comments, suggestions: c.suggestions, find: c.find };
  };
  const at = (word) => { const e = me().view.editor; return e.text(0, e.len()).indexOf(word); };
  const send = (type, dt) => me().view.root.dispatchEvent(new ClipboardEvent(type, { clipboardData: dt, bubbles: true, cancelable: true }));
  window.wd = {
    at,
    // Puts the selection on a word, or the caret where its paragraph ends.
    select(word) { const p = at(word); if (p < 0) return false; me().view.focus(); me().view.setSelection(p, p + word.length); return true; },
    endOf(word) {
      const p = at(word);
      if (p < 0) return false;
      const e = me().view.editor, row = e.blockAt(p);
      me().view.focus();
      me().view.setCaret(row.start + row.len);
      return true;
    },
    copy(word) { if (!wd.select(word)) return false; wd.clip = new DataTransfer(); send('copy', wd.clip); return true; },
    paste() { const dt = new DataTransfer(); for (const t of wd.clip.types) dt.setData(t, wd.clip.getData(t)); send('paste', dt); },
    pasteHtml(html) { const dt = new DataTransfer(); dt.setData('text/html', html); dt.setData('text/plain', 'x'); send('paste', dt); },
    pasteImage(b64) {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'chart.png', { type: 'image/png' }));
      send('paste', dt);
    },
    // How often each of these words is in the document.
    count(words) {
      const e = me().view.editor, seen = new Map();
      for (const [w] of e.text(0, e.len()).matchAll(/zq[a-u]+x/g)) seen.set(w, (seen.get(w) ?? 0) + 1);
      return words.map((w) => seen.get(w) ?? 0);
    },
    keys: [],
    pauses: [],
  };
  // Work per key: its handler, and the frame that shows it. Waiting for the
  // frame is left out, since that is the screen's doing.
  document.addEventListener('keydown', (e) => {
    if (e.key.length !== 1 || e.metaKey || e.ctrlKey || !wd.timing) return;
    requestAnimationFrame(() => {
      const from = performance.now();
      const done = () => wd.keys.push(performance.now() - from + me().view.stats.lastInputMs);
      const c = new MessageChannel();
      c.port1.onmessage = () => { c.port1.close(); done(); };
      c.port2.postMessage(0);
    });
  }, true);
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        const s = [...e.scripts].sort((a, b) => b.duration - a.duration)[0];
        wd.pauses.push([Math.round(e.duration), s ? `${s.sourceFunctionName || s.invoker}@${s.sourceURL.split('/').pop()} ${Math.round(s.duration)}` : 'no script']);
      }
    }).observe({ type: 'long-animation-frame' });
  } catch {}
}"""


def report_html(pages, rng):
    """A report of about `pages` pages: headings, prose, lists and tables."""
    def prose(n):
        return ' '.join(rng.choice(WORDS) for _ in range(n))
    out = []
    for page in range(pages):
        out.append(f'<h2>Part {page + 1} {prose(4)}</h2>')
        for i in range(4):
            lead, bold, rest = prose(30), prose(5), prose(60)
            out.append(f'<p>{lead} <b>{bold}</b> {rest}</p>')
            if i == 1 and page % 3 == 0:
                out.append('<ul>' + ''.join(f'<li>{prose(8)}</li>' for _ in range(4)) + '</ul>')
            if i == 2 and page % 4 == 0:
                rows = ''.join('<tr>' + ''.join(f'<td>{prose(2)}</td>' for _ in range(4)) + '</tr>' for _ in range(5))
                out.append(f'<table>{rows}</table>')
    return ''.join(out)


class Desk:
    """What a group of people wrote: how often each marked word should be in
    the document, and which of them somebody suggests to take out."""

    def __init__(self):
        self.words = {}
        self.leaving = set()
        self.made = 0

    def word(self):
        self.made += 1
        n, letters = self.made, ''
        while n:
            n, r = divmod(n, 20)
            letters += 'abcdefghijklmnoprstu'[r]
        # Only the end is an x, so no word is the start of another.
        return f'zq{letters}x'

    def check(self, count):
        """[word, wanted, got] for all that are not as they should be."""
        words = [w for w in self.words if w not in self.leaving]
        return [[w, self.words[w], n] for w, n in zip(words, count(words)) if n != self.words[w]]


class Worker:
    def __init__(self, page, desk, seed, client=0):
        self.page, self.desk, self.rng = page, desk, random.Random(seed)
        self.mine = []  # words a later task may come back to
        self.keys = 0
        self.suggesting = False
        self.images = 0
        self.tasks = {}
        page.evaluate(SETUP)
        page.evaluate('(n) => { window.wdClient = n; }', client)

    def js(self, expr, arg=None):
        return self.page.evaluate(expr, arg)

    def press(self, key, n=1):
        for _ in range(n):
            self.page.keyboard.press(key.replace('Mod', MOD))
        self.keys += n

    def type(self, text):
        self.page.keyboard.type(text)
        self.keys += len(text)

    def typed(self, text):
        """Types text and times some of it. That part has a gap after each key:
        without one the browser has the next key ready before it draws, and
        the time of one key would be that of a whole burst."""
        if self.rng.random() > TIMED:
            return self.type(text)
        self.page.wait_for_timeout(30)
        self.js('() => { wd.timing = true; }')
        self.page.keyboard.type(text, delay=15)
        self.keys += len(text)
        self.page.wait_for_timeout(30)
        self.js('() => { wd.timing = false; }')

    def prose(self, n):
        return ' '.join(self.rng.choice(WORDS) for _ in range(n))

    def note(self, word, n=1):
        self.desk.words[word] = n
        self.mine.append(word)
        # The day's work moves on, and nobody formats last week's word.
        del self.mine[:-60]

    def pick(self):
        """A word written earlier that nobody is about to take out."""
        for word in self.rng.sample(self.mine, len(self.mine)):
            if self.desk.words.get(word) == 1 and word not in self.desk.leaving and self.js('(w) => wd.at(w) >= 0', word):
                return word
        return None

    def go(self):
        word = self.pick()
        if word:
            self.js('(w) => wd.endOf(w)', word)
        else:
            self.js("""(share) => {
              const v = me().view, e = v.editor;
              const n = e.blockCount();
              for (let i = Math.floor(n * share); i < n; i++) {
                const b = e.blocks(i, i + 1)[0];
                if (b.kind === 0 && b.depth === 0 && b.text.length > 20) { v.focus(); v.setCaret(b.start + b.len); return; }
              }
              v.focus(); v.setCaret(e.len());
            }""", self.rng.random())

    # --- tasks

    def write(self):
        self.go()
        self.press('Enter')
        for _ in range(self.rng.randint(1, 3)):
            word = self.desk.word()
            self.typed(f'{self.prose(self.rng.randint(4, 9))} {word} {self.prose(5)}')
            if self.rng.random() < 0.6:
                slip = self.prose(1)
                self.typed(f' {slip}')
                self.press('Backspace', len(slip) + 1)
            self.typed('. ')
            self.note(word)

    def format(self):
        word = self.pick()
        if word and self.js('(w) => wd.select(w)', word):
            self.press(self.rng.choice(['Mod+b', 'Mod+i', 'Mod+u']))
            if self.rng.random() < 0.3:
                self.press('Mod+z')

    def undo(self):
        """Writes something, takes it all back, and half the time wants it
        after all."""
        self.go()
        word = self.desk.word()
        self.typed(f' {self.prose(3)} {word}')
        back = 0
        while self.js('(w) => wd.at(w) >= 0', word) and back < 12:
            self.press('Mod+z')
            back += 1
        self.desk.words[word] = self.js('(w) => wd.count([w])[0]', word)
        if back and self.rng.random() < 0.5:
            self.press('Mod+Shift+z', back)
            self.desk.words[word] = self.js('(w) => wd.count([w])[0]', word)

    def table(self):
        self.go()
        self.press('Enter')
        self.js('() => me().view.insertTable(3, 3)')
        for i in range(9):
            word = self.desk.word()
            self.typed(word)
            self.note(word)
            if i < 8:
                self.press('Tab')
        if self.rng.random() < 0.5:
            self.press('Tab')  # out of the last cell, which adds a row
            word = self.desk.word()
            self.typed(word)
            self.note(word)

    def image(self):
        # Images stay in the document inline, so a day has a few dozen at most.
        if self.images >= 20:
            return self.write()
        self.images += 1
        self.go()
        self.press('Enter')
        self.js('(b) => wd.pasteImage(b)', png(120 + self.images, 80))
        self.page.wait_for_function('() => !(me().view.uploading > 0)')

    def find(self):
        self.go()
        self.press('Mod+f')
        self.page.wait_for_function("() => document.activeElement?.closest('.tpw-find')")
        self.type(self.rng.choice(['school', 'teacher', 'spring']))
        self.press('Enter', 3)
        self.press('Escape')

    def comment(self):
        word = self.pick()
        if word and self.js('(w) => wd.select(w)', word):
            self.page.keyboard.press(f'{MOD}+Alt+KeyM')
            self.page.wait_for_function("() => document.activeElement?.closest('.tpw-comments')")
            self.type(self.prose(6))
            self.press('Mod+Enter')
        if self.rng.random() < 0.6:
            self.js("""() => {
              const { comments } = me(), open = comments.store.list();
              if (open.length > 4) (open[0].id.length % 2 ? comments.resolve(open[0].id) : comments.remove(open[0].id));
            }""")

    def suggest(self):
        """Writes as a suggestion and suggests to take out a word."""
        self.js("() => me().view.setMode('suggest')")
        self.go()
        word = self.desk.word()
        self.typed(f' {self.prose(4)} {word}')
        self.note(word)
        old = self.pick()
        if old and old != word and self.js('(w) => wd.select(w)', old):
            self.desk.leaving.add(old)
            self.press('Backspace')
        self.js("() => me().view.setMode('edit')")

    def review(self):
        """Accepts every suggestion. The caller sees to it that this person
        has them all."""
        self.js('() => me().suggestions.acceptAll()')
        for word in self.desk.leaving:
            self.desk.words[word] = 0
        self.desk.leaving.clear()

    def copy(self):
        word = self.pick()
        if not word or not self.js('(w) => wd.copy(w)', word):
            return
        self.go()
        self.type(' ')
        self.js('() => wd.paste()')
        self.desk.words[word] += 1

    TASKS = [('write', 40), ('format', 14), ('undo', 10), ('table', 2), ('image', 1), ('find', 6),
             ('comment', 6), ('suggest', 8), ('copy', 7)]

    def task(self):
        names, weights = zip(*self.TASKS)
        name = self.rng.choices(names, weights)[0]
        self.tasks[name] = self.tasks.get(name, 0) + 1
        getattr(self, name)()
        return name

    # --- measuring

    def times(self):
        """Milliseconds per key and the longest pause since the last call."""
        out = self.js("""() => {
          const k = wd.keys.sort((a, b) => a - b), at = (p) => k.length ? +k[Math.min(k.length - 1, Math.floor(k.length * p))].toFixed(2) : 0;
          const out = { keys: k.length, median: at(0.5), p99: at(0.99), max: at(1), pause: 0, by: '' };
          for (const [ms, by] of wd.pauses) if (ms > out.pause) [out.pause, out.by] = [ms, by];
          wd.keys = []; wd.pauses = [];
          return out;
        }""")
        return out


def kept(page, cdp):
    """What the page holds on to after a garbage collection."""
    page.evaluate('() => { if (window.wd) { wd.clip = null; } }')
    for _ in range(3):  # what a finalizer lets go of needs another round
        cdp.send('HeapProfiler.collectGarbage')
        page.wait_for_timeout(30)
    m = {x['name']: x['value'] for x in cdp.send('Performance.getMetrics')['metrics']}
    return {
        'heapMB': round(m['JSHeapUsedSize'] / 1e6, 2),
        'nodes': int(m['Nodes']),
        'listeners': int(m['JSEventListeners']),
        'wasmMB': round(page.evaluate("async () => (await (await import('/pkg/treapwriter_wasm.js')).default()).memory.buffer.byteLength") / 1e6, 2),
        'elements': page.evaluate("() => document.querySelectorAll('*').length"),
    }
