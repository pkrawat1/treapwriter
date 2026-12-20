"""Requirement 5: only changed blocks re-render; a keystroke stays under 8 ms."""
from harness import test, eq, run

BUDGET_MS = 8.0


def tag_elements(ed):
    ed.js("""(() => {
      window.__els = new Map();
      for (const r of wg.view.rows) window.__els.set(r.el, r.text ?? r.key);
    })()""")


def replaced(ed):
    return ed.js("""(() => wg.view.rows.filter((r) => !window.__els.has(r.el)).map((r) => r.text ?? String(r.key)))()""")


@test
def only_changed_block_rerenders(ed):
    ed.open()
    ed.caret('Numbered', 4)
    ed.js("""(() => {
      window.__muts = [];
      new MutationObserver((rs) => { for (const r of rs) window.__muts.push(r.target); })
        .observe(document.getElementById('editor'), { childList: true, characterData: true, subtree: true });
      window.__leaf = (n) => { for (; n; n = n.parentNode) if (n.wgRow) return n.wgRow; return null; };
    })()""")
    tag_elements(ed)
    ed.type('x')
    touched = ed.js("""(() => [...new Set(window.__muts.map((t) => {
      const r = window.__leaf(t);
      return r ? (r.text ?? 'container') : 'root';
    }))])()""")
    eq(touched, ['Numbxered items count themselves'], 'only the edited block was touched')
    eq(replaced(ed), [], 'no element was replaced')
    eq(ed.js('wg.view.stats.rebuiltLeaves'), 1)
    # Enter changes the list but leaves every other block alone.
    tag_elements(ed)
    ed.press('Enter')
    new = replaced(ed)
    assert len(new) <= 2, new


@test
def keystroke_time_on_seed(ed):
    ed.open()
    ed.caret('This page', 10)
    ed.type('warm', delay=0)
    ed.js('wg.view.stats.inputMs.length = 0')
    ed.type('the quick brown fox jumps over the lazy dog ' * 2, delay=0)
    times = ed.js('wg.view.stats.inputMs.slice()')
    times.sort()
    median = times[len(times) // 2]
    p95 = times[int(len(times) * 0.95)]
    assert len(times) >= 80, len(times)
    assert p95 < BUDGET_MS, f'p95 {p95:.2f} ms'
    return {'keystroke_ms_median': round(median, 3), 'keystroke_ms_p95': round(p95, 3), 'max': round(times[-1], 3)}


@test
def keystroke_includes_layout(ed):
    """Input handling plus the browser's own style and layout pass, per key."""
    ed.open()
    ed.caret('This page', 10)
    res = ed.js("""(async () => {
      const root = document.getElementById('editor');
      const out = [];
      for (let i = 0; i < 60; i++) {
        const t0 = performance.now();
        root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'k', bubbles: true, cancelable: true }));
        root.getBoundingClientRect(); root.offsetHeight;
        out.push(performance.now() - t0);
        await new Promise((r) => requestAnimationFrame(r));
      }
      out.sort((a, b) => a - b);
      return { median: out[30], p95: out[57] };
    })()""")
    assert res['p95'] < BUDGET_MS, res
    return {'with_layout_ms_median': round(res['median'], 3), 'with_layout_ms_p95': round(res['p95'], 3)}


if __name__ == '__main__':
    run()
