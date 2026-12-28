"""onTransaction: one event per change of the document, local or a peer's,
with the text changes a host needs to carry its own ranges along."""
from harness import test, eq, run
from test_collab import open_collab, place, wait_converged
from test_composition import cdp, comp, commit

LISTEN = """() => {
  window.log = [];
  const v = tpw.view, was = v.onTransaction;
  v.onTransaction = (tr) => { was(tr); log.push(tr); };
}"""


def listen(ed):
    ed.page.evaluate(LISTEN)


def log(ed):
    """The events so far, with `changes` flattened to [from, delLen, insLen]."""
    return ed.js("log.splice(0).map((t) => ({ kind: t.kind, remote: t.remote, changes: t.changes && t.changes.map((c) => [c.from, c.delLen, c.insLen]) }))")


def peer(ed, script):
    """Runs `script(e, p)` on a second editor with the same document and
    returns the batch it made, ready for the view."""
    return ed.js("""(src) => {
      const own = tpw.editor.collabSendable();
      if (own) tpw.editor.collabReceive(own.batch, true, []);
      const p = new tpw.editor.constructor();
      p.fromJSON(tpw.editor.toJSON());
      (0, eval)('(' + src + ')')(p);
      window.batch = p.collabSendable().batch;
    }""", script)


@test
def one_event_per_local_edit(ed):
    ed.open()
    at = ed.caret('Treapwriter DOM view', 8)
    listen(ed)
    seq = ed.js('tpw.editor.changeSeq()')
    ed.type('X')
    tr = ed.js('({ ...log[0], n: log.length })')
    eq([tr['n'], tr['kind'], tr['remote'], tr['seq'] - seq], [1, 'edit', False, 1])
    eq(tr['changes'], [{'from': at, 'delLen': 0, 'insLen': 1}])
    eq(tr['selection'], {'anchor': at + 1, 'head': at + 1})
    log(ed)
    ed.kb.insert_text('\U0001F600')
    eq(log(ed), [{'kind': 'edit', 'remote': False, 'changes': [[at + 1, 0, 2]]}], 'an emoji is two units')
    ed.press('Mod+z')
    got = log(ed)
    eq([got[0]['kind'], len(got), len(got[0]['changes'])], ['undo', 1, 2], 'one undo entry, both inserts')
    ed.press('Mod+Shift+z')
    eq([x['kind'] for x in log(ed)], ['redo'])
    ed.select(at - 8, at)
    ed.press('Mod+b')
    eq(log(ed), [{'kind': 'mark', 'remote': False, 'changes': []}], 'formatting moves no text')


@test
def an_edit_of_several_applications_lists_them_all(ed):
    """A host that maps through `changes` must land where mapPositions does,
    also when one command made more than one application."""
    ed.open()
    ed.caret('Treapwriter DOM view', 8)
    listen(ed)
    out = ed.js("""(() => {
      const v = tpw.view, e = tpw.editor;
      const seq = e.changeSeq(), len = e.len();
      v.command((ctx, from) => {
        e.applyEdit(from, from, 'ab', 1, 1);
        e.changeSeq();
        e.applyEdit(from + 1, from + 2, 'xyz', 1, 2);
        return { anchor: from, head: from };
      });
      const [tr] = log;
      const map = (p) => tr.changes.reduce((q, c) => (q > c.from + c.delLen ? q - c.delLen + c.insLen : q), p);
      return { n: log.length, count: tr.changes.length, same: map(len) === v.mapPositions([len], seq)[0] };
    })()""")
    eq(out, {'n': 1, 'count': 2, 'same': True})


@test
def a_host_range_follows_its_text(ed):
    ed.open()
    out = ed.js("""(() => {
      const v = tpw.view, e = tpw.editor;
      e.load('hello world', 0);
      v.refresh();
      const start = v.leaves[0].start;
      const seq = e.changeSeq();
      const range = [start + 6, start + 11];
      v.setCaret(start);
      v.command((ctx, from) => (e.applyEdit(from, from, 'oh, \\u{1F600} ', 1, 1), { anchor: from, head: from }));
      const [from, to] = v.mapPositions(range, seq);
      const leaf = v.index.leafAt(from);
      const word = leaf.text.slice(from - leaf.start, to - leaf.start);
      // Text put right behind the range stays outside when asked.
      v.setCaret(to);
      const now = e.changeSeq();
      v.command((ctx, at) => (e.applyEdit(at, at, 's', 1, 2), { anchor: at, head: at }));
      const ends = [v.mapPositions([to], now, 1)[0] - to, v.mapPositions([to], now, -1)[0] - to];
      e.load('gone', 0);
      return { word, ends, lost: v.mapPositions(range, seq) };
    })()""")
    eq(out, {'word': 'world', 'ends': [1, 0], 'lost': None})


@test
def a_remote_batch_is_one_remote_event(ed):
    ed.open()
    ed.caret('Treapwriter DOM view', 0)
    peer(ed, "(p) => { const at = p.blocks(0, 1)[0].pos; p.applyEdit(at, at, 'one ', 7, 1); p.applyEdit(at, at, '\\u{1F600}', 7, 2); }")
    listen(ed)
    ed.js("(() => { window.changed = []; const v = tpw.view, was = v.onChange; v.onChange = (c) => { was(c); changed.push([c.kind, c.remote]); }; })()")
    at = ed.leaf('Treapwriter DOM view')['start']
    ed.js('tpw.view.applyRemote(batch, false)')
    eq(log(ed), [{'kind': 'remote', 'remote': True, 'changes': [[at, 0, 4], [at, 0, 2]]}])
    eq(ed.js('changed'), [['remote', True]], 'onChange hears of it too')
    eq(ed.leaf('\U0001F600one Treapwriter')['start'], at)


@test
def the_views_own_batch_coming_back_is_no_event(ed):
    ed.open()
    ed.caret('Treapwriter DOM view', 0)
    ed.type('ab')
    listen(ed)
    ed.js('tpw.view.applyRemote(tpw.editor.collabSendable().batch, true)')
    eq(log(ed), [])


@test
def an_edit_nobody_announced_is_told_before_the_batch(ed):
    ed.open()
    at = ed.leaf('Treapwriter DOM view')['start']
    peer(ed, "(p) => { const at = p.blocks(0, 1)[0].pos; p.applyEdit(at, at, 'peer ', 7, 1); }")
    listen(ed)
    ed.js("(at) => { tpw.editor.applyEdit(at + 2, at + 2, '!!!', 1, 1); tpw.view.applyRemote(batch, false); }", at)
    got = log(ed)
    eq([(t['remote'], t['changes']) for t in got], [(False, [[at + 2, 0, 3]]), (True, [[at, 0, 5]])])


@test
def edits_made_in_a_handler_are_told_in_order(ed):
    ed.open()
    ed.caret('Treapwriter DOM view', 0)
    listen(ed)
    ed.js("""(() => {
      const v = tpw.view, was = v.onTransaction;
      let once = true;
      v.onTransaction = (tr) => {
        if (once) { once = false; v.applyUntracked((e) => e.applyEdit(v.sel.head, v.sel.head, '++', 1, 1)); }
        was(tr);
      };
    })()""")
    ed.type('a')
    seqs = ed.js('log.map((t) => t.seq)')
    eq(len(seqs), 2)
    assert seqs[0] < seqs[1], seqs
    eq(ed.js('log[0].changes.length + log[1].changes.length'), 2)


@test
def a_handler_that_throws_breaks_nothing(ed):
    ed.open()
    ed.caret('Treapwriter DOM view', 0)
    peer(ed, "(p) => { const at = p.blocks(0, 1)[0].pos; p.applyEdit(at, at, 'peer ', 7, 1); }")
    ed.js("(() => { tpw.view.onTransaction = () => { throw new Error('host bug'); }; })()")
    ed.type('ab')
    ed.js('window.mapped = tpw.view.applyRemote(batch, false, [0])')
    assert ed.js('Array.isArray(mapped)'), 'the transport got its answer'
    ed.type('c')
    ed.page.wait_for_timeout(50)
    assert ed.leaf('peer abcTreapwriter')
    eq(len(ed.errors), 4, 'every failure still reaches the console')
    ed.errors.clear()


@test
def a_composition_is_told_once_when_it_commits(ed):
    ed.open()
    at = ed.caret('Treapwriter DOM view', 0)
    listen(ed)
    s = cdp(ed)
    comp(s, 'に')
    comp(s, 'にほ')
    eq(log(ed), [])
    commit(s, '日本')
    ed.page.wait_for_function('log.length > 0')
    eq(log(ed), [{'kind': 'dom', 'remote': False, 'changes': [[at, 0, 2]]}])


@test
def a_loaded_document_has_no_changes_to_map(ed):
    ed.open()
    listen(ed)
    ed.js("tpw.view.applyUntracked((e) => e.load('new', 0), 'load')")
    eq(log(ed), [{'kind': 'load', 'remote': False, 'changes': None}])


@test
def peers_edits_leave_an_open_comment_box_alone(ed):
    ed.open()
    at = ed.leaf('Treapwriter DOM view')['start']
    ed.select(at, at + 8)
    ed.js('tpw.comments.beginComment()')
    peer(ed, "(p) => { const at = p.blocks(0, 1)[0].pos; p.applyEdit(at, at, 'peer ', 7, 1); }")
    ed.js('tpw.view.applyRemote(batch, false)')
    assert ed.js('!!tpw.comments.pending'), 'still composing'
    eq(ed.js('tpw.comments.pending.from - tpw.view.leaves[0].start'), 5)


@test
def two_views_settle_without_echoes(ed):
    """The collab page sends from onChange; a peer's edit must not make it
    send again, or every keystroke would go round for ever."""
    p = open_collab(ed.page, ed.backend)
    ed.js("""(() => {
      window.told = { alice: [], bob: [] };
      for (const n of ['alice', 'bob']) {
        const v = tpwc.clients.get(n).view, was = v.onTransaction;
        v.onTransaction = (t) => { was(t); told[n].push(t.remote); };
      }
    })()""")
    place(p, 'alice', 'Each ', 0)
    ed.type('hey', delay=30)
    wait_converged(p)
    ed.page.wait_for_timeout(300)
    told = ed.js('told')
    eq(told['alice'], [False] * 3)
    # Keystrokes made while a submit is under way travel as one batch.
    assert told['bob'] and all(told['bob']), told


if __name__ == '__main__':
    run()
