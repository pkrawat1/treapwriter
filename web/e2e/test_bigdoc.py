"""Requirement 7: virtualization above ~2000 blocks; a 10 MB document types smoothly."""
from harness import test, eq, run
import sys

MAC = sys.platform == 'darwin'


def load_big(ed):
    ed.open()
    ed.page.click('#big-btn')
    ed.page.wait_for_function('window.wg.bigLoadMs', timeout=60000)
    return ed.js('wg.bigLoadMs')


def rendered(ed):
    return ed.js("""(() => ({
      leaves: document.querySelectorAll('#editor [data-wg-leaf], #editor p, #editor li, #editor h1, #editor h2, #editor h3, #editor blockquote, #editor pre').length,
      spacers: document.querySelectorAll('#editor > .wg-spacer').length,
      blocks: wg.editor.blockCount(),
      first: wg.view.leaves[0]?.idx, last: wg.view.leaves[wg.view.leaves.length - 1]?.idx,
    }))()""")


def wait_frames(ed, n=3):
    ed.js(f"""new Promise((r) => {{ let k = {n}; const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); }})""")


@test
def seed_doc_is_not_virtualized(ed):
    ed.open()
    eq(ed.js("document.querySelectorAll('#editor > .wg-spacer').length"), 0)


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
    ed.js('wg.view.focus()')
    ed.caret(ed.js('wg.view.leaves[3].text.slice(0, 3)'), 2, nth=0)
    ed.type('warm')
    ed.js('wg.view.stats.inputMs.length = 0')
    ed.type('typing into a ten megabyte document ' * 2)
    times = sorted(ed.js('wg.view.stats.inputMs.slice()'))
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
      const x = document.getElementById('editor').getBoundingClientRect().left + 20;
      const mid = box.top + box.height / 2;
      for (const dy of [0, -4, 4, -8, 8, -12, 12]) {
        const el = document.elementFromPoint(x, mid + dy);
        if (el && el.closest('#editor') && el.id !== 'editor') return { x, y: mid + dy };
      }
      return null;
    })()""", timeout=5000).json_value()
    r = rendered(ed)
    mid = ed.js("wg.view.leaves.filter((l) => l.idx > 10000).length")
    assert mid > 20, (mid, r)
    assert r['leaves'] < 500, r
    # Typing where the user clicked in the middle of the document.
    ed.page.mouse.click(box['x'], box['y'])
    before = ed.sel()['head']
    ed.type('mid')
    after = ed.sel()['head']
    eq(after, before + 3)
    leaf = ed.js(f"wg.view.leaves.find((r) => r.start <= {after} && {after} <= r.start + r.len)")
    assert 'mid' in leaf['text'], leaf['text']


@test
def caret_block_stays_rendered(ed):
    load_big(ed)
    ed.js('wg.view.focus()')
    ed.caret(ed.js('wg.view.leaves[2].text.slice(0, 3)'), 1)
    pos = ed.sel()['head']
    ed.js("document.getElementById('scroller').scrollTop = document.getElementById('scroller').scrollHeight / 3")
    wait_frames(ed, 4)
    still = ed.js(f"wg.view.leaves.some((r) => r.start <= {pos} && {pos} <= r.start + r.len)")
    assert still, 'the caret block stays in the DOM while scrolled away'
    eq(ed.dom_sel()['head'], pos)
    ed.type('Q')
    eq(ed.sel()['head'], pos + 1)


@test
def doc_end_and_start_keys(ed):
    load_big(ed)
    ed.js('wg.view.focus()')
    ed.press('Meta+ArrowDown' if MAC else 'Control+End')
    end = ed.js('wg.editor.len()')
    last = ed.js('wg.view.index.lastLeaf()')
    eq(ed.sel()['head'], last['start'] + last['len'])
    assert ed.sel()['head'] >= end - 2
    ed.type('END')
    assert ed.js('wg.view.index.lastLeaf().text').endswith('END')
    ed.press('Meta+ArrowUp' if MAC else 'Control+Home')
    first = ed.js('wg.view.index.firstLeaf()')
    eq(ed.sel()['head'], first['start'])


if __name__ == '__main__':
    run()
