"""A short working day, for what scripts/long-session.py measures over a long
one. Nothing here is timed: it counts what a page holds on to, and compares
one stretch of work with the same stretch before it, so a busy machine cannot
fail it.
"""
import random

import harness
import workday
from harness import FIREFOX, test, eq, run
from test_collab import open_collab, wait_converged
from test_composition import cdp
from workday import Desk, Worker, kept, report_html

workday.TIMED = 0  # no pauses for a clock

LOAD = """(html) => { tpw.view.selectAll(); wd.pasteHtml(html); tpw.editor.clearHistory(); }"""

# Work that leaves the document as it was, `n` times over: whatever is more at
# the end is something the editor kept.
ROUND = r"""async ({ n }) => {
  const { view: v, editor: e, comments, suggestions, find } = tpw;
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  const home = v.leaves.find((l) => l.kind === 0 && l.depth === 0 && l.len > 100).start + 10;
  const hash = e.docHash();
  const type = (text) => { for (const ch of text) document.execCommand('insertText', false, ch); };
  v.focus();
  for (let i = 0; i < n; i++) {
    v.setCaret(home);
    type('some words ');
    v.setSelection(home, home + 11);
    document.execCommand('delete');

    v.setSelection(home, home + 8);
    v.toggleMark(1);
    v.toggleMark(1);

    v.setSelection(home, home + 8);
    const id = comments.addComment('look here', home, home + 8);
    await frame();
    comments.remove(typeof id === 'string' ? id : comments.store.list()[0].id);

    v.setMode('suggest');
    v.setCaret(home);
    type('perhaps ');
    await frame();
    v.setMode('edit');
    suggestions.rejectAll();

    v.setCaret(home);
    v.insertTable(2, 2);
    await frame();
    v.undo();

    find.open();
    await frame();
    find.close();
    v.focus();
    if (i % 10 === 0) await frame();
  }
  return e.docHash() === hash;
}"""


@test(backends=['wasm'])
def the_same_work_again_leaves_nothing_more(ed):
    """More than the undo history and the change feed hold, so both are full
    before the counting starts."""
    if FIREFOX:
        raise harness.firefox.Unsupported('no count of nodes and listeners')
    ed.open()
    w = Worker(ed.page, Desk(), 1)
    w.js(LOAD, report_html(6, random.Random(1)))
    s = cdp(ed)
    s.send('Performance.enable')
    out = []
    for n in (110, 60, 60):
        assert w.js(ROUND, {'n': n}), 'the document is as it was'
        ed.page.wait_for_timeout(700)
        out.append(kept(ed.page, s))
    a, b = out[1:]
    for k in ('listeners', 'elements'):
        assert abs(b[k] - a[k]) <= 3, (k, out)
    # The browser has an undo list of its own for what it typed itself. It
    # holds the last 1000 steps, each with the text node it typed into, and a
    # round has two of them. A page cannot empty it.
    assert b['nodes'] - a['nodes'] <= 2 * 60 + 3, out
    # A deleted comment leaves a note of itself for the undo that wants it back.
    assert b['heapMB'] < a['heapMB'] * 1.03 + 0.1, out
    assert b['wasmMB'] <= a['wasmMB'] + 0.2, out
    return out


@test(backends=['wasm'])
def a_short_day_loses_nothing_and_leaves_no_more_than_the_document(ed):
    ed.open()
    desk = Desk()
    w = Worker(ed.page, desk, 3)
    w.js(LOAD, report_html(8, random.Random(3)))
    while w.keys < 1500:
        w.task()
    for name, _ in Worker.TASKS:
        if name not in w.tasks:
            getattr(w, name)()
    w.review()
    eq(desk.check(lambda words: w.js('(x) => wd.count(x)', words)), [])
    if FIREFOX:
        return
    ed.page.wait_for_timeout(500)
    s = cdp(ed)
    s.send('Performance.enable')
    old = kept(ed.page, s)
    doc = w.js('() => JSON.stringify(tpw.editor.toJSON())')
    threads = w.js('() => JSON.stringify(tpw.comments.store.snapshot())')
    ed.open()
    w.js("""([doc, threads]) => {
      tpw.comments.store.load(JSON.parse(threads));
      tpw.view.applyUntracked((e) => e.fromJSON(JSON.parse(doc)));
      tpw.view.refresh();
      tpw.view.focus();
    }""", [doc, threads])
    ed.page.wait_for_timeout(500)
    new = kept(ed.page, s)
    for k in ('nodes', 'listeners', 'elements'):
        assert old[k] <= new[k] * 1.15 + 40, (k, old, new)
    return {'old': old, 'new': new}


@test(backends=['wasm'])
def three_people_share_a_short_day(ed):
    open_collab(ed.page, 'wasm', 'clients=3&latency=0')
    desk = Desk()
    team = [Worker(ed.page, desk, 20 + i, client=i) for i in range(3)]
    ids = ed.js('[...tpwc.clients.keys()]')

    def turn(i):
        ed.js('(i) => { window.wdClient = i; }', i)
        return team[i]

    turn(0).js('(html) => { me().view.selectAll(); wd.pasteHtml(html); }', report_html(4, random.Random(5)))
    wait_converged(ed.page)
    for part in range(4):
        # Each of them once works on without a connection.
        away = ids[part] if part < 3 else None
        if away:
            ed.js('(id) => tpwc.setOffline(id, true)', away)
        for i in [0, 1, 2] * 3:
            turn(i).task()
        if away:
            ed.js('(id) => tpwc.setOffline(id, false)', away)
        wait_converged(ed.page)
        turn(part % 3).review()
        wait_converged(ed.page)
    for i in range(3):
        eq(desk.check(lambda words: turn(i).js('(x) => wd.count(x)', words)), [], ids[i])
    eq(ed.js('new Set([...tpwc.clients.values()].map((c) => JSON.stringify([...c.comments.store.threads.values()].sort((a, b) => (a.id < b.id ? -1 : 1))))).size'), 1)


OPEN_AND_CLOSE = """async ([n, html]) => {
  const { createEditor } = await import('/src/index.js');
  for (let i = 0; i < n; i++) {
    const box = document.createElement('div');
    document.body.append(box);
    const ed = await createEditor({ parent: box, doc: html, comments: { user: { id: 'a', name: 'A' } }, suggestions: true, wordCount: true });
    ed.focus();
    ed.view.insertTable(2, 2);
    ed.ui.comments.addComment('here', 1, 5);
    if (i % 4 === 0) await new Promise((r) => requestAnimationFrame(r));
    ed.destroy();
    box.remove();
  }
}"""


@test(backends=['wasm'])
def a_hundred_editors_come_and_go(ed):
    if FIREFOX:
        raise harness.firefox.Unsupported('no count of nodes and listeners')
    ed.open()
    s = cdp(ed)
    s.send('Performance.enable')
    html = report_html(5, random.Random(2))
    out = []
    for n in (10, 45, 45):
        ed.page.evaluate(OPEN_AND_CLOSE, [n, html])
        ed.page.wait_for_timeout(300)
        out.append(kept(ed.page, s))
    a, _, b = out
    eq((b['listeners'], b['elements']), (a['listeners'], a['elements']))
    assert b['nodes'] <= a['nodes'] + 3, out
    assert b['heapMB'] < a['heapMB'] * 1.1 + 0.5, out
    # What went is in the memory of the next: ninety documents would be more.
    assert b['wasmMB'] < 3 * out[0]['wasmMB'], out
    return out


@test(backends=['wasm'])
def an_editor_of_one_person_keeps_no_changes_for_a_server(ed):
    ed.open()
    out = ed.js("""(async () => {
      const { createEditor } = await import('/src/index.js');
      const { TpwEditor } = await (await import('/src/backend.js')).loadBackend();
      const own = new TpwEditor();
      own.load('a line of text', 0);
      const seen = [];
      for (const opts of [{ doc: 'a line of text' }, { editor: own }]) {
        const box = document.createElement('div');
        document.body.append(box);
        const e = await createEditor({ parent: box, ...opts });
        if (opts.doc) e.setHTML('<p>a line of text</p>');
        e.view.setSelection(1, 5);
        for (let i = 0; i < 1500; i++) e.view.toggleMark(1);
        let sent = null;
        try { sent = e.editor.collabSendable().batch.changes.length; } catch { sent = 'throws'; }
        const undone = (e.view.undo(), e.view.undo(), e.view.canUndo());
        seen.push([e.editor.collabPendingCount() < 1100, sent, undone]);
        // It is still an editor that a document can be loaded into.
        if (opts.doc) e.setJSON(e.getJSON());
        e.destroy();
        box.remove();
      }
      return seen;
    })()""")
    eq(out, [[True, 'throws', True], [False, 1500, True]])


if __name__ == '__main__':
    run()
