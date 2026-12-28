"""Requirement 7: virtualization above ~2000 blocks; a 10 MB document types smoothly."""
from harness import test, eq, run
import sys

MAC = sys.platform == 'darwin'


def load_big(ed):
    ed.open()
    ed.page.click('#big-btn')
    ed.page.wait_for_function('window.tpw.bigLoadMs', timeout=60000)
    return ed.js('tpw.bigLoadMs')


def rendered(ed):
    return ed.js("""(() => ({
      leaves: document.querySelectorAll('#editor [data-tpw-leaf], #editor p, #editor li, #editor h1, #editor h2, #editor h3, #editor blockquote, #editor pre').length,
      spacers: document.querySelectorAll('#editor > .tpw-spacer').length,
      blocks: tpw.editor.blockCount(),
      first: tpw.view.leaves[0]?.idx, last: tpw.view.leaves[tpw.view.leaves.length - 1]?.idx,
    }))()""")


def wait_frames(ed, n=3):
    ed.js(f"""new Promise((r) => {{ let k = {n}; const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); }})""")


@test
def seed_doc_is_not_virtualized(ed):
    ed.open()
    eq(ed.js("document.querySelectorAll('#editor > .tpw-spacer').length"), 0)


@test
def big_doc_loads_virtualized(ed):
    t = load_big(ed)
    r = rendered(ed)
    assert r['blocks'] > 100000, r
    assert r['leaves'] < 400, r
    assert r['spacers'] >= 1, r
    height = ed.js("document.getElementById('editor').getBoundingClientRect().height")
    assert height > r['blocks'] * 10, f'spacers give the full document height ({height})'
    return {'blocks': r['blocks'], 'rendered_leaves': r['leaves'], 'load_ms': round(t['load']), 'load_and_first_render_ms': round(t['total'])}


# The JS mock answers blockCount() and blocks() by scanning the whole text,
# about 300 ms each at 10 MB, so only the real core is held to a budget.
@test(backends=['wasm'])
def big_doc_typing_speed(ed):
    load_big(ed)
    ed.js('tpw.view.focus()')
    ed.caret(ed.js('tpw.view.leaves[3].text.slice(0, 3)'), 2, nth=0)
    ed.type('warm')
    ed.js('tpw.view.stats.inputMs.length = 0')
    ed.type('typing into a ten megabyte document ' * 2)
    times = sorted(ed.js('tpw.view.stats.inputMs.slice()'))
    median = times[len(times) // 2]
    p95 = times[int(len(times) * 0.95)]
    assert p95 < 16, f'p95 {p95:.2f} ms'
    ed.press('Enter')
    ed.type('x')
    return {'keystroke_ms_median': round(median, 3), 'keystroke_ms_p95': round(p95, 3), 'max': round(times[-1], 3)}


@test
def scrolling_renders_the_viewport(ed):
    load_big(ed)
    total = ed.js("document.getElementById('scroller').scrollHeight")
    ed.js(f"document.getElementById('scroller').scrollTop = {total // 2}")
    # The middle of the viewport can fall in the margin between two
    # paragraphs, so the probe takes the nearest line within a few pixels.
    box = ed.page.wait_for_function("""(() => {
      const box = document.getElementById('scroller').getBoundingClientRect();
      const x = tpw.view.leaves[0].el.getBoundingClientRect().left + 20;
      const mid = box.top + box.height / 2;
      for (const dy of [0, -4, 4, -8, 8, -12, 12]) {
        const el = document.elementFromPoint(x, mid + dy);
        if (el && el.closest('#editor') && el.id !== 'editor') return { x, y: mid + dy };
      }
      return null;
    })()""", timeout=5000).json_value()
    r = rendered(ed)
    mid = ed.js("tpw.view.leaves.filter((l) => l.idx > 10000).length")
    assert mid > 20, (mid, r)
    assert r['leaves'] < 500, r
    # Typing where the user clicked in the middle of the document.
    ed.page.mouse.click(box['x'], box['y'])
    before = ed.sel()['head']
    ed.type('mid')
    after = ed.sel()['head']
    eq(after, before + 3)
    leaf = ed.js(f"tpw.view.leaves.find((r) => r.start <= {after} && {after} <= r.start + r.len)")
    assert 'mid' in leaf['text'], leaf['text']


@test
def caret_block_stays_rendered(ed):
    load_big(ed)
    ed.js('tpw.view.focus()')
    ed.caret(ed.js('tpw.view.leaves[2].text.slice(0, 3)'), 1)
    pos = ed.sel()['head']
    ed.js("document.getElementById('scroller').scrollTop = document.getElementById('scroller').scrollHeight / 3")
    wait_frames(ed, 4)
    still = ed.js(f"tpw.view.leaves.some((r) => r.start <= {pos} && {pos} <= r.start + r.len)")
    assert still, 'the caret block stays in the DOM while scrolled away'
    eq(ed.dom_sel()['head'], pos)
    ed.type('Q')
    eq(ed.sel()['head'], pos + 1)


@test
def doc_end_and_start_keys(ed):
    load_big(ed)
    ed.js('tpw.view.focus()')
    ed.press('Meta+ArrowDown' if MAC else 'Control+End')
    end = ed.js('tpw.editor.len()')
    last = ed.js('tpw.view.index.lastLeaf()')
    eq(ed.sel()['head'], last['start'] + last['len'])
    assert ed.sel()['head'] >= end - 2
    ed.type('END')
    assert ed.js('tpw.view.index.lastLeaf().text').endswith('END')
    ed.press('Meta+ArrowUp' if MAC else 'Control+Home')
    first = ed.js('tpw.view.index.firstLeaf()')
    eq(ed.sel()['head'], first['start'])


@test
def selecting_to_either_end_of_a_big_document(ed):
    load_big(ed)
    ed.js("""(() => { const l = tpw.view.leaves[5]; tpw.view.focus(); tpw.view.setCaret(l.start + 1); })()""")
    at = ed.sel()['head']
    ed.press('Meta+Shift+ArrowDown' if MAC else 'Control+Shift+End')
    wait_frames(ed)
    eq(ed.sel(), {'anchor': at, 'head': ed.js('(() => { const l = tpw.view.index.lastLeaf(); return l.start + l.len; })()')})
    eq(ed.js('tpw.view.leaves.at(-1).idx === tpw.view.index.lastLeaf().idx'), True, 'the end is on screen')
    ed.press('Meta+Shift+ArrowUp' if MAC else 'Control+Shift+Home')
    wait_frames(ed)
    eq(ed.sel(), {'anchor': at, 'head': ed.js('tpw.view.index.firstLeaf().start')})


def to_middle(ed):
    """Scrolls the big document to its middle, as a drag of the scrollbar does."""
    load_big(ed)
    ed.js("(() => { const s = document.getElementById('scroller'); s.scrollTop = s.scrollHeight / 2; })()")
    ed.page.wait_for_timeout(600)
    box = ed.js("(() => { const r = document.getElementById('scroller').getBoundingClientRect(); return { x: r.left + r.width / 2, top: r.top, bottom: r.bottom }; })()")
    ed.page.mouse.move(box['x'], 450)
    return box


def top_of(ed):
    return ed.js("document.getElementById('scroller').scrollTop")


def line_at(ed, y):
    """The leaf nearest window height `y`: [idx, top]."""
    return ed.js("""(y) => {
      const rows = tpw.view.leaves.map((l) => [l.idx, l.el.getBoundingClientRect().top]);
      return rows.reduce((a, b) => (Math.abs(b[1] - y) < Math.abs(a[1] - y) ? b : a));
    }""", y)


def top_of_leaf(ed, idx):
    return ed.js("(i) => tpw.view.leaves.find((l) => l.idx === i)?.el.getBoundingClientRect().top", idx)


def wheel(ed, dy, ticks):
    # The mock core walks the whole document for each tick, which in Firefox
    # leaves the page seconds behind the wheel.
    ed.js("""(() => {
      window.wheeled = 0;
      window.wheelCount ??= addEventListener('wheel', (e) => { window.wheeled += e.deltaY; }, { passive: true, capture: true }) ?? true;
    })()""")
    for _ in range(ticks):
        ed.page.mouse.wheel(0, dy)
        ed.page.wait_for_timeout(30)
    ed.page.wait_for_function(f'Math.abs(window.wheeled - {dy * ticks}) < 1', timeout=20000)
    still = 0
    while still < 4:
        top = top_of(ed)
        ed.page.wait_for_timeout(250)
        still = still + 1 if top_of(ed) == top else 0


@test
def the_wheel_moves_a_big_document_by_exactly_its_ticks(ed):
    to_middle(ed)
    start = top_of(ed)
    wheel(ed, 120, 1)
    ed.page.wait_for_timeout(2000)
    one = top_of(ed) - start
    assert abs(one - 120) <= 2, one
    start = top_of(ed)
    wheel(ed, 120, 10)
    ed.page.wait_for_timeout(2000)
    ten = top_of(ed) - start
    assert abs(ten - 1200) <= 20, ten
    # Upwards the blocks that come in were never measured, so what counts is
    # how far the text moved on screen.
    for _ in range(4):
        idx, y = line_at(ed, 150)
        wheel(ed, -120, 8)
        ed.page.wait_for_timeout(300)
        up = top_of_leaf(ed, idx) - y
        assert abs(up - 960) <= 4, up
    return {'one': one, 'ten': ten}


@test
def a_click_in_a_big_document_leaves_the_caret_under_the_pointer(ed):
    box = to_middle(ed)
    for turn in range(4):
        ed.page.mouse.click(box['x'], 450)
        ed.page.wait_for_timeout(800)
        r = ed.js("""(() => {
          const v = tpw.view, r = v._caretRect(v._leafRowAt(v.sel.head), v.sel.head);
          return [r.top, r.bottom];
        })()""")
        assert r[0] - 10 <= 450 <= r[1] + 10, (turn, r)
        # Typing and a new paragraph leave the line where it is too.
        idx, y = line_at(ed, 300)
        ed.type('a\U0001F600')
        ed.press('Enter')
        ed.page.wait_for_timeout(300)
        assert abs(top_of_leaf(ed, idx) - y) < 1, (turn, y, top_of_leaf(ed, idx))
        ed.press('Mod+z')
        ed.page.wait_for_timeout(100)
        assert abs(top_of_leaf(ed, idx) - y) < 1, (turn, y, top_of_leaf(ed, idx))
        wheel(ed, -3000 if turn % 2 else 3000, 1)


@test
def the_place_in_a_big_document_survives_another_width(ed):
    to_middle(ed)
    idx, y = line_at(ed, 0)
    for width in (500, 1000, 1200):
        ed.page.set_viewport_size({'width': width, 'height': 900})
        ed.page.wait_for_timeout(400)
        # The toolbar wraps too, so the text's own box moves down.
        box = ed.js("document.getElementById('scroller').getBoundingClientRect().top")
        first = ed.js("(t) => tpw.view.leaves.find((l) => l.el.getBoundingClientRect().bottom > t + 1).idx", box)
        assert abs(first - idx) <= 3, (width, first, idx)


@test
def the_place_survives_a_width_that_changes_in_the_frame_of_a_scroll(ed):
    """The scroll's frame runs in the new layout, before the view has put the
    text back where it was."""
    to_middle(ed)
    first = """() => {
      const top = document.getElementById('scroller').getBoundingClientRect().top;
      return tpw.view.leaves.find((l) => l.el.getBoundingClientRect().bottom > top + 1).idx;
    }"""
    was = ed.js(first)
    for width in (500, 900, 420, 1000, 600):
        ed.js("""(width) => {
          const scroller = document.getElementById('scroller');
          scroller.style.maxWidth = `${width}px`;
          scroller.dispatchEvent(new Event('scroll'));
        }""", width)
        ed.page.wait_for_timeout(400)
        now = ed.js(first)
        assert abs(now - was) <= 1, (width, now, was)


@test
def tables_scroll_past_by_their_own_height(ed):
    ed.open()
    ed.js("""(() => {
      const v = tpw.view, e = tpw.editor;
      const lines = Array.from({ length: 2400 }, (_, i) => `paragraph ${i} \U0001F600` + ' some more words'.repeat(i % 9));
      v.setSelection(0, e.len());
      e.load(lines.join('\\n'), 1);
      v.refresh();
      for (let i = 700; i >= 500; i -= 10) {
        v.setCaret(1);
        let lo = 0, hi = e.len();
        while (lo < hi) { const m = (lo + hi) >> 1; if (e.blockAt(m) < i) lo = m + 1; else hi = m; }
        v.setCaret(lo + 1);
        v.insertTable(4, 3);
        if (e.canMergeCells !== false) e.tableMergeCells(v.sel.head, 0, 0, 2, 1, 1, 0);
        v.refresh();
      }
      v.setCaret(v.index.firstLeaf().start);
    })()""")
    ed.js("(() => { const s = document.getElementById('scroller'); s.scrollTop = tpw.view._heights.yOfBlock(700); })()")
    ed.page.wait_for_timeout(400)
    ed.page.mouse.move(600, 450)
    tables = 0
    for sign in (-1, 1):
        for _ in range(8):
            idx, y = line_at(ed, 200 if sign < 0 else 800)
            for _ in range(5):
                ed.page.mouse.wheel(0, sign * 100)
                ed.page.wait_for_timeout(20)
            ed.page.wait_for_timeout(200)
            moved = y - top_of_leaf(ed, idx)
            assert abs(moved - sign * 500) <= 2, (sign, idx, moved)
            tables += ed.js("document.querySelectorAll('#editor > table').length")
    assert tables > 0
    return {'tables_seen': tables, 'merged': ed.js("document.querySelectorAll('#editor td[rowspan], #editor td[colspan]').length")}


@test
def find_next_goes_on_while_someone_else_types_in_a_big_document(ed):
    to_middle(ed)
    ed.js("""(() => {
      for (const p of [600, 400, 200]) tpw.editor.applyEdit(p, p, 'needle ', 1, 0);
      tpw.view.refresh();
      tpw.view.setCaret(1);
      tpw.find.open();
    })()""")
    ed.type('needle')
    ed.page.wait_for_function('tpw.find.res?.starts.length === 3 && !tpw.find._run && !tpw.find._stale', timeout=20000)
    ed.page.wait_for_timeout(1500)
    at = ed.js('tpw.find.index')
    for steps, key in ((1, 'Enter'), (0, 'Shift+Enter')):
        stale = ed.js("(() => { tpw.view.applyUntracked((ed) => { ed.applyEdit(1, 1, 'x', 2, 0); }); return tpw.find._stale; })()")
        eq(stale, True)
        ed.press(key)
        ed.page.wait_for_function('!tpw.find._stale', timeout=20000)
        eq(ed.js('tpw.find.index'), (at + steps) % 3, key)


@test(backends=['wasm'])
def find_next_shows_every_match_in_a_big_document(ed):
    to_middle(ed)
    # Far apart, one of them in a table.
    ed.js("""(() => {
      const n = tpw.editor.blockCount();
      const at = (i) => { let lo = 0, hi = tpw.editor.len(); while (lo < hi) { const m = (lo + hi) >> 1; if (tpw.editor.blockAt(m) < i) lo = m + 1; else hi = m; } return lo + 1; };
      for (let k = 11; k > 0; k--) { const p = at(Math.floor((n * k) / 12)); tpw.editor.applyEdit(p, p, 'needle\U0001F600 ', 1, 0); }
      tpw.view.refresh();
      tpw.view.setCaret(at(Math.floor(n / 3)));
      tpw.view.insertTable(2, 2);
      const c = tpw.view.sel.head; tpw.editor.applyEdit(c, c, 'needle\U0001F600 in a cell', 1, 0);
      tpw.view.refresh();
      tpw.view.setCaret(1);
      tpw.find.open();
    })()""")
    ed.type('needle\U0001F600')
    ed.page.wait_for_function('tpw.find.res?.starts.length === 12 && !tpw.find._run && !tpw.find._stale', timeout=20000)
    seen = set()
    for step in range(12):
        ed.press('Enter')
        ed.page.wait_for_timeout(500)
        r = ed.js("""(() => {
          // The bar shows the match without moving the editor's selection.
          const v = tpw.view, at = tpw.find.res.starts[tpw.find.index], leaf = v._leafRowAt(at);
          if (!leaf) return { at, text: null };
          const r = v._caretRect(leaf, at), s = document.getElementById('scroller').getBoundingClientRect();
          return { at, text: leaf.text.slice(at - leaf.start, at - leaf.start + 8), in: r.top >= s.top && r.bottom <= s.bottom, y: r.top };
        })()""")
        eq(r['text'], 'needle\U0001F600', step)
        assert r['in'], (step, r)
        seen.add(r['at'])
    eq(len(seen), 12)


@test(backends=['wasm'])
def one_comment_does_not_slow_typing_in_a_big_document(ed):
    to_middle(ed)
    out = {}
    for name in ('without', 'with'):
        idx, _ = line_at(ed, 450)
        ed.js("(i) => { const l = tpw.view.leaves.find((x) => x.idx >= i && x.len > 12); tpw.view.focus(); tpw.view.setCaret(l.start + 1); tpw.at = l.start; }", idx)
        if name == 'with':
            ed.js("tpw.comments.addComment('here', tpw.at + 2, tpw.at + 9); tpw.view.setCaret(tpw.at + 1)")
            ed.page.wait_for_function('tpw.comments.index.ready', timeout=10000)
        # From the key event to the end of the frame that shows it.
        ed.js("""(() => {
          tpw.frames = [];
          if (tpw.timer) return;
          tpw.timer = true;
          document.addEventListener('keydown', () => {
            const t = performance.now();
            requestAnimationFrame(() => {
              const c = new MessageChannel();
              const waited = performance.now();
              c.port1.onmessage = () => tpw.frames.push({ work: performance.now() - waited, input: tpw.view.stats.lastInputMs, all: performance.now() - t });
              c.port2.postMessage(0);
            });
          }, true);
        })()""")
        ed.type('typing beside a comment, forty letters', delay=30)
        ed.page.wait_for_timeout(200)
        frames = ed.js('tpw.frames')
        times = sorted(f['work'] + f['input'] for f in frames)
        out[name] = round(times[len(times) // 2], 2)
        out[name + '_all'] = round(sorted(f['all'] for f in frames)[len(frames) // 2], 2)
    a = ed.js("(() => { const a = [...tpw.comments.anchors.values()][0]; return tpw.editor.text(a.from, a.to); })()")
    eq(len(a), 7)
    assert out['with'] < 16, out
    return out


@test(backends=['wasm'])
def one_suggestion_does_not_slow_typing_in_a_big_document(ed):
    to_middle(ed)
    ed.page.wait_for_function('tpw.suggestions.ready', timeout=60000)
    out = {}
    for name in ('edit', 'suggest'):
        idx, _ = line_at(ed, 450)
        ed.js("(i) => { const l = tpw.view.leaves.find((x) => x.idx >= i && x.len > 12); tpw.view.focus(); tpw.view.setCaret(l.start + 1); tpw.at = l.start; }", idx)
        if name == 'suggest':
            # One suggestion beside the caret, and every key typed adds to it.
            ed.js("tpw.view.setMode('suggest'); tpw.view.setSelection(tpw.at + 3, tpw.at + 8)")
            ed.press('Delete')
            ed.js('tpw.view.setCaret(tpw.at + 3)')
        # From the key event to the end of the frame that shows it.
        ed.js("""(() => {
          tpw.frames = [];
          if (tpw.timer) return;
          tpw.timer = true;
          document.addEventListener('keydown', () => {
            const t = performance.now();
            requestAnimationFrame(() => {
              const c = new MessageChannel();
              const waited = performance.now();
              c.port1.onmessage = () => tpw.frames.push({ work: performance.now() - waited, input: tpw.view.stats.lastInputMs, all: performance.now() - t });
              c.port2.postMessage(0);
            });
          }, true);
        })()""")
        ed.type('typing beside a suggestion, forty letters', delay=30)
        ed.page.wait_for_timeout(200)
        frames = ed.js('tpw.frames')
        times = sorted(f['work'] + f['input'] for f in frames)
        out[name] = round(times[len(times) // 2], 2)
        out[name + '_all'] = round(sorted(f['all'] for f in frames)[len(frames) // 2], 2)
    eq(ed.js('tpw.suggestions.count()'), 1)
    eq(ed.js("[...tpw.suggestions.suggestions.values()][0].ins.length"), 41)
    assert ed.js("document.querySelectorAll('.tpw-suggestions .tpw-sug-card').length") == 1
    assert out['suggest'] < 16, out
    return out


# A long document of short and wrapped lines, a peer that edits it, and a
# reader somewhere in the middle. `top()` is the line at the window's top.
READING = r"""async ({ n, kind }) => {
  const v = tpw.view, e = tpw.editor;
  const text = Array.from({ length: n }, (_, i) => `line ${i} ` + (i % 7 === 3 ? 'wrapped words here '.repeat(25) : 'short')).join('\n');
  const peer = new e.constructor();
  for (const ed of [e, peer]) { ed.load(text, 0); if (kind) ed.setBlockKind(0, ed.len(), kind, 1, 0); }
  v.refresh();
  v.setSelection(v.leaves[0].start);
  const { fetchRows } = await import('/src/dom/model.js');
  const S = document.getElementById('scroller');
  const wait = (k = 6) => new Promise((r) => { const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); });
  const at = (ed, i) => fetchRows(ed, i, i + 1)[0].start;
  const top = () => {
    const t = S.getBoundingClientRect().top;
    const l = v.leaves.find((x) => x.el.getBoundingClientRect().bottom > t + 1);
    return l && [l.text.slice(0, 9), l.el.getBoundingClientRect().top - t];
  };
  const add = (ed, i) => ed.applyEdit(at(ed, i), at(ed, i), 'added\n', 2, Date.now());
  const drop = (ed, i) => ed.applyEdit(at(ed, i), at(ed, i + 1), '', 2, Date.now());
  const send = () => {
    const s = peer.collabSendable();
    peer.collabReceive(s.batch, true, new Uint32Array());
    v.applyRemote(s.batch, false);
  };
  window.Q = { v, e, peer, S, wait, at, top, add, drop, send };
  // In steps, the way a reader gets there, so blocks get measured.
  for (let i = 0; i < 12; i++) { S.scrollTop += 700; await wait(2); }
  await wait();
}"""


def reading(ed, n, kind=0):
    ed.open()
    ed.js(READING, {'n': n, 'kind': kind})


def eq_place(got, want, msg):
    # Blocks sit at fractions of a pixel, and the scroll offset is whole.
    assert got and got[0] == want[0] and abs(got[1] - want[1]) <= 1, (msg, got, want)


def stays(ed, n, act, virtual_after):
    reading(ed, n)
    before = ed.js('Q.top()')
    ed.js("async () => { %s; await Q.wait(8); }" % act)
    eq_place(ed.js('Q.top()'), before, act)
    eq(ed.js('Boolean(Q.v._heights)'), virtual_after)


@test
def the_page_stays_when_the_document_becomes_long_or_short(ed):
    stays(ed, 2000, 'Q.add(Q.peer, 5); Q.send()', True)
    stays(ed, 2000, 'Q.add(Q.peer, 1990); Q.send()', True)
    stays(ed, 2001, 'Q.drop(Q.peer, 1990); Q.send()', False)
    stays(ed, 2001, 'Q.drop(Q.peer, 5); Q.send()', False)


@test
def the_page_stays_when_one_batch_edits_above_and_below_it(ed):
    stays(ed, 3000, 'Q.add(Q.peer, 2900); Q.add(Q.peer, 5); Q.send()', True)
    stays(ed, 3000, 'Q.add(Q.peer, 2900); Q.drop(Q.peer, 5); Q.send()', True)
    stays(ed, 3000, 'Q.v.applyUntracked((e) => { Q.add(e, 2900); Q.add(e, 5); })', True)


@test
def the_page_stays_when_a_table_goes_in_elsewhere(ed):
    for idx in (5, 2900):
        stays(ed, 3000, f'Q.v.applyUntracked((e) => e.insertTable(Q.at(e, {idx}), 3, 2, 2, Date.now()))', True)


@test
def a_big_document_shows_its_text_after_it_was_hidden(ed):
    for what in ('Q.S', 'document.body'):
        for edit in ('', 'Q.add(Q.peer, 5); Q.send();'):
            reading(ed, 3000)
            before = ed.js('Q.top()')
            ed.js("async () => { const p = %s; p.style.display = 'none'; await Q.wait(); %s await Q.wait(); p.style.display = ''; await Q.wait(8); }" % (what, edit))
            eq_place(ed.js('Q.top()'), before, (what, edit))


@test
def a_long_list_is_numbered_from_its_start(ed):
    reading(ed, 3000, kind=10)
    # Line i is item i + 1 of the only list.
    wrong = """(shift) => Q.v.leaves.filter((l) => l.text.startsWith('line ') && l.el.value !== Number(l.text.split(' ')[1]) + 1 + (l.idx > 5 ? shift : 0))
      .map((l) => [l.text.slice(0, 9), l.el.value])"""
    assert ed.js('Q.v.leaves.at(-1).idx') > 200
    eq(ed.js(wrong, 0), [])
    ed.js('async () => { Q.add(Q.peer, 5); Q.send(); await Q.wait(); }')
    eq(ed.js(wrong, 1), [], 'a peer added an item before the ones drawn')


if __name__ == '__main__':
    run()
