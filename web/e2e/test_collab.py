"""Real-time collaboration in the DOM view (dom-collab.html): concurrent
typing converges, local carets and IME compositions survive remote edits,
peers' carets follow them, and offline edits merge on reconnect."""
import os
import re
import subprocess
import time

from harness import test, eq, run, BASE, MOD
from test_scroll import load

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
SERVER = os.path.join(REPO, 'target', 'debug', 'treapwriter-server')

SEEDS = range(int(os.environ.get('TPW_SEEDS', 6)))

PARA2 = 'Each '
PARA3 = 'Move the'


def open_collab(page, backend, query=''):
    q = '&'.join(x for x in ['backend=mock' if backend == 'mock' else '', query] if x)
    page.goto(f'{BASE}/dom-collab.html?{q}')
    page.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    # Alice's seed formatting has reached everyone.
    page.wait_for_function('tpwc.converged()', timeout=10000)
    return page


def leaf(page, client, prefix):
    row = page.evaluate("""(a) => {
      const r = tpwc.clients.get(a.client).view.leaves.find((r) => r.text.includes(a.prefix));
      return r ? { start: r.start, len: r.len, text: r.text } : null;
    }""", {'client': client, 'prefix': prefix})
    assert row, f'{client}: no leaf with {prefix!r}'
    return row


def place(page, client, prefix, off, head=None):
    """Focuses `client`'s editor with the caret `off` units into the leaf
    containing `prefix` (None: its end), or a selection to `head`."""
    # Found and set in one go: what a peer types between the two would leave
    # the caret short of where the leaf is by then.
    pos = page.evaluate("""(a) => {
      const v = tpwc.clients.get(a.client).view;
      const r = v.leaves.find((r) => r.text.includes(a.prefix));
      if (!r) return null;
      const pos = r.start + (a.off ?? r.len);
      v.focus();
      v.setSelection(pos, a.head === null ? pos : r.start + a.head);
      return pos;
    }""", {'client': client, 'prefix': prefix, 'off': off, 'head': head})
    assert pos is not None, f'{client}: no leaf with {prefix!r}'
    return pos


def texts(page, client):
    return page.evaluate("(id) => tpwc.clients.get(id).view.leaves.map((r) => r.text)", client)


def wait_converged(page, timeout=15000):
    page.wait_for_function('tpwc.converged()', timeout=timeout)
    hashes = page.evaluate('tpwc.hashes()')
    eq(len(set(hashes)), 1, 'every editor has the same document')
    # The page repaints its badge on a timer.
    page.wait_for_function("document.getElementById('convergence-badge').textContent === 'converged'", timeout=2000)


def dom_caret(page, client):
    """The DOM selection's head mapped back through `client`'s view."""
    return page.evaluate("""(id) => {
      const s = document.getSelection();
      return tpwc.clients.get(id).view.domToPos(s.focusNode, s.focusOffset);
    }""", client)


@test
def concurrent_typing_converges(ed):
    p = open_collab(ed.page, ed.backend, 'latency=400')
    place(p, 'alice', PARA2, None)
    p.keyboard.type(' Alice was here.', delay=5)
    place(p, 'bob', PARA2, 0)
    p.keyboard.type('Bob first. ', delay=5)
    # Neither has seen the other's text yet: the edits really are concurrent.
    assert 'Alice was here' not in ' '.join(texts(p, 'bob'))
    assert 'Bob first' not in ' '.join(texts(p, 'alice'))
    wait_converged(p)
    para = leaf(p, 'alice', PARA2)['text']
    assert para.startswith('Bob first. Each column'), para
    assert para.endswith('Alice was here.'), para
    eq(texts(p, 'alice'), texts(p, 'bob'))
    # The DOM shows the model in both columns.
    for c in ('alice', 'bob'):
        dom = p.evaluate("(id) => document.getElementById(id + '-editor').innerText", c)
        assert 'Bob first. Each column' in dom and 'Alice was here.' in dom, dom


@test
def remote_edit_above_keeps_caret_on_its_character(ed):
    p = open_collab(ed.page, ed.backend, 'latency=50')
    pos = place(p, 'bob', PARA3, 9)
    before = leaf(p, 'bob', PARA3)['text']
    at = 9
    # Alice adds a word to the heading and a whole paragraph above Bob.
    a1 = leaf(p, 'alice', 'Collaborating')['start']
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, 'Live ')", {'at': a1})
    a2 = leaf(p, 'alice', PARA2)['start']
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, 'A brand new paragraph.\\n')", {'at': a2})
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.some((r) => r.text === 'A brand new paragraph.')", timeout=5000)
    r = leaf(p, 'bob', PARA3)
    eq(r['text'], before)
    sel = p.evaluate("tpwc.clients.get('bob').view.getSelection()")
    eq(sel, {'anchor': r['start'] + at, 'head': r['start'] + at}, 'the model caret moved with the text')
    eq(dom_caret(p, 'bob'), r['start'] + at, 'the DOM caret moved with the text')
    assert sel['head'] > pos
    eq(p.evaluate("document.activeElement.id"), 'bob-editor', 'focus stays with Bob')
    # Typing lands on the same character as before.
    p.keyboard.type('Z')
    eq(leaf(p, 'bob', PARA3)['text'], before[:at] + 'Z' + before[at:])
    wait_converged(p)


@test
def remote_edit_in_the_same_block_keeps_caret_and_selection(ed):
    p = open_collab(ed.page, ed.backend, 'latency=50')
    place(p, 'bob', PARA3, 9, 14)
    before = leaf(p, 'bob', PARA3)['text']
    a = leaf(p, 'alice', PARA3)['start']
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, '>> ')", {'at': a})
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.some((r) => r.text.startsWith('>> Move'))", timeout=5000)
    r = leaf(p, 'bob', PARA3)
    sel = p.evaluate("tpwc.clients.get('bob').view.getSelection()")
    eq(sel, {'anchor': r['start'] + 12, 'head': r['start'] + 17})
    eq(p.evaluate("document.getSelection().toString()"), before[9:14], 'the same text stays selected')
    # The rerender touched only the edited block.
    eq(p.evaluate("tpwc.clients.get('bob').view.stats.rebuiltLeaves"), 1)


@test
def remote_caret_follows_the_peer(ed):
    p = open_collab(ed.page, ed.backend, 'latency=50')
    caret_gap = """(a) => {
      const bob = tpwc.clients.get('bob');
      const els = bob.cursors.els.get('alice');
      if (!els || els.box.hidden) return null;
      const r = els.caret.getBoundingClientRect();
      const row = bob.view.leaves.find((r) => r.text.includes(a.prefix));
      const pt = bob.view.posToDom(row.start + a.off);
      const range = document.createRange();
      range.setStart(pt.node, pt.offset);
      const want = range.getClientRects()[0];
      return Math.abs(r.left + 1 - want.left) + Math.abs(r.top - want.top);
    }"""
    place(p, 'alice', PARA2, 5)
    p.wait_for_function(f'({caret_gap})({{prefix: "{PARA2}", off: 5}}) !== null && ({caret_gap})({{prefix: "{PARA2}", off: 5}}) < 2', timeout=5000)
    info = p.evaluate("""(() => {
      const els = tpwc.clients.get('bob').cursors.els.get('alice');
      return { name: els.flag.textContent, flagged: els.box.classList.contains('flagged'),
               color: getComputedStyle(els.caret).backgroundColor, layerEditable: els.box.closest('[contenteditable=true]') === null };
    })()""")
    eq(info['name'], 'Alice')
    assert info['flagged'], 'an active peer shows the name flag'
    assert info['color'] not in ('', 'rgba(0, 0, 0, 0)'), info
    assert info['layerEditable'], 'the overlay is outside the editable root'
    # Alice types: her caret in Bob's column moves along with her text.
    p.keyboard.type('xyz')
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.some((r) => r.text.startsWith('Each xyzcolumn'))", timeout=5000)
    p.wait_for_function(f'({caret_gap})({{prefix: "{PARA2}", off: 8}}) < 2', timeout=5000)
    # A selection shows as highlight rectangles, and Bob's own selection is untouched.
    place(p, 'bob', PARA3, 0)
    place(p, 'alice', PARA2, 0, 40)
    p.wait_for_function("tpwc.clients.get('bob').cursors.els.get('alice').sels.length > 0", timeout=5000)
    eq(p.evaluate("tpwc.clients.get('bob').view.getSelection()")['anchor'], leaf(p, 'bob', PARA3)['start'])
    # Bob's own edits above move Alice's caret too (through his unconfirmed text).
    place(p, 'alice', PARA2, 8)
    p.wait_for_function(f'({caret_gap})({{prefix: "{PARA2}", off: 8}}) < 2', timeout=5000)
    p.evaluate("tpwc.setOffline('bob', true)")
    b = leaf(p, 'bob', PARA2)['start']
    p.evaluate("(a) => tpwc.edit('bob', a.at, a.at, 'QQ')", {'at': b})
    p.wait_for_function(f'({caret_gap})({{prefix: "{PARA2}", off: 10}}) < 2', timeout=5000)
    p.evaluate("tpwc.setOffline('bob', false)")
    wait_converged(p)


@test
def the_caret_of_a_peer_back_online_is_where_they_last_put_it(ed):
    p = open_collab(ed.page, ed.backend, 'latency=300')
    p.evaluate("tpwc.setOffline('alice', true)")
    place(p, 'alice', PARA2, 0)
    # The first place is held by now, and the second still on its way.
    p.wait_for_timeout(600)
    place(p, 'alice', PARA2, 9)
    p.wait_for_timeout(120)
    p.evaluate("tpwc.setOffline('alice', false)")
    p.wait_for_timeout(1500)
    eq(p.evaluate("tpwc.clients.get('bob').book.local(tpwc.clients.get('bob').editor).map((c) => c.head)"), [leaf(p, 'bob', PARA2)['start'] + 9])


@test
def idle_peers_lose_flag_then_caret(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0&flagMs=300&idleMs=900')
    place(p, 'alice', PARA2, 3)
    box = "tpwc.clients.get('bob').cursors.els.get('alice')"
    p.wait_for_function(f"{box} && !{box}.box.hidden && {box}.box.classList.contains('flagged')", timeout=3000)
    p.wait_for_function(f"!{box}.box.classList.contains('flagged') && !{box}.box.hidden", timeout=3000)
    p.wait_for_function(f"{box}.box.hidden", timeout=3000)
    place(p, 'alice', PARA2, 6)
    p.wait_for_function(f"!{box}.box.hidden && {box}.box.classList.contains('flagged')", timeout=3000)


def cdp(page):
    return page.context.new_cdp_session(page)


@test
def ime_composition_survives_remote_edits(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    place(p, 'bob', PARA3, 9)
    before = leaf(p, 'bob', PARA3)['text']
    p.evaluate(f"window.__el = tpwc.clients.get('bob').view.leaves.find((r) => r.text.includes('{PARA3}')).el")
    s = cdp(p)
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    s.send('Input.imeSetComposition', {'text': 'にほ', 'selectionStart': 2, 'selectionEnd': 2})
    assert p.evaluate("!!tpwc.clients.get('bob').view.composing")
    # Alice edits the same block before the composition, and the heading.
    a = leaf(p, 'alice', PARA3)['start']
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, 'AA ')", {'at': a})
    h = leaf(p, 'alice', 'Collaborating')['start']
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, 'Top ')", {'at': h})
    p.wait_for_function("tpwc.clients.get('bob').editor.textContent(0, tpwc.clients.get('bob').editor.len()).includes('Top Collab')", timeout=5000)
    mid = p.evaluate("""(() => {
      const bob = tpwc.clients.get('bob');
      return { composing: !!bob.view.composing, same: window.__el.isConnected && window.__el === bob.view.leaves.find((r) => r.text.includes('Move the')).el,
               dom: window.__el.textContent, heading: document.querySelector('#bob-editor h1')?.textContent ?? '' };
    })()""")
    assert mid['composing'], 'the composition is still running'
    assert mid['same'], 'the composing block element was neither replaced nor moved'
    eq(mid['dom'], before[:9] + 'にほ' + before[9:], 'the composing block waits for compositionend')
    assert mid['heading'].startswith('Top ') or ed.backend == 'mock', mid
    s.send('Input.imeSetComposition', {'text': 'にほん', 'selectionStart': 3, 'selectionEnd': 3})
    s.send('Input.insertText', {'text': '日本'})
    want = 'AA ' + before[:9] + '日本' + before[9:]
    r = leaf(p, 'bob', PARA3)
    eq(r['text'], want, 'the commit lands after the remote text, nothing reverted')
    eq(p.evaluate("tpwc.clients.get('bob').view.getSelection()")['head'], r['start'] + 3 + 9 + 2)
    eq(p.evaluate("window.__el.isConnected ? window.__el.textContent : document.querySelector('#bob-editor').innerText"), want)
    eq(dom_caret(p, 'bob'), r['start'] + 3 + 9 + 2)
    wait_converged(p)
    eq(leaf(p, 'alice', PARA3)['text'], want)
    # One undo removes the committed text only.
    p.keyboard.press(f'{MOD}+z')
    eq(leaf(p, 'bob', PARA3)['text'], 'AA ' + before)


def compose_through(p, s, remote):
    """Bob composes にほ at offset 9 of PARA3, `remote()` runs mid-
    composition, then Bob commits 日本. Returns the text before."""
    place(p, 'bob', PARA3, 9)
    before = leaf(p, 'bob', PARA3)['text']
    p.evaluate(f"window.__el = tpwc.clients.get('bob').view.leaves.find((r) => r.text.includes('{PARA3}')).el")
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    s.send('Input.imeSetComposition', {'text': 'にほ', 'selectionStart': 2, 'selectionEnd': 2})
    v = p.evaluate("tpwc.clients.get('bob').editor.collabVersion()")
    remote()
    p.wait_for_function(f"tpwc.clients.get('bob').editor.collabVersion() > {v}", timeout=5000)
    p.wait_for_timeout(50)
    assert p.evaluate("!!tpwc.clients.get('bob').view.composing"), 'still composing'
    assert p.evaluate("window.__el.isConnected"), 'the composing element stayed in the document'
    s.send('Input.insertText', {'text': '日本'})
    return before


@test
def a_colour_picked_before_composing_survives_a_remote_edit(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    place(p, 'bob', PARA2, 5)
    p.evaluate("async () => (await import('/src/dom/formatting.js')).setStyle(tpwc.clients.get('bob').view, 'color', '#00aa00')")
    s = cdp(p)
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    p.evaluate("(at) => tpwc.edit('alice', at, at, 'AA ')", leaf(p, 'alice', PARA3)['start'])
    p.wait_for_function("tpwc.clients.get('bob').view.leaves.some((r) => r.text.startsWith('AA '))", timeout=5000)
    assert p.evaluate("!!tpwc.clients.get('bob').view.composing"), 'still composing'
    s.send('Input.insertText', {'text': '日本'})
    wait_converged(p)
    for who in ('alice', 'bob'):
        eq(p.evaluate("""(who) => {
          const r = tpwc.clients.get(who).view.leaves.find((r) => r.text.includes('日本'));
          let at = 0;
          return r.spans.map(([n, , , attrs]) => [r.text.slice(at, at += n), attrs?.color]).filter((x) => x[1]);
        }""", who), [['日本', '#00aa00']], who)


@test
def ime_composition_survives_a_remote_split_of_its_block(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    s = cdp(p)
    a = leaf(p, 'alice', PARA3)['start']
    before = compose_through(p, s, lambda: p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, '\\n')", {'at': a + 4}))
    eq(leaf(p, 'bob', 'the 日本')['text'], before[4:9] + '日本' + before[9:])
    eq(leaf(p, 'bob', 'Move')['text'], 'Move')
    wait_converged(p)
    eq(texts(p, 'alice'), texts(p, 'bob'))


@test
def ime_composition_survives_a_peer_deleting_the_block_above(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    s = cdp(p)
    b = leaf(p, 'alice', PARA2)
    c = leaf(p, 'alice', PARA3)
    # Alice deletes the whole paragraph above Bob's, block boundary included.
    before = compose_through(p, s, lambda: p.evaluate("(a) => tpwc.edit('alice', a.from, a.to, '')", {'from': b['start'], 'to': c['start']}))
    eq(leaf(p, 'bob', PARA3)['text'], before[:9] + '日本' + before[9:])
    eq(len(texts(p, 'bob')), 2)
    wait_converged(p)


@test(backends=['wasm'])
def ime_composition_in_a_list_survives_a_peer_joining_the_paragraph_above(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    p.evaluate("""(() => { const c = tpwc.clients.get('alice'); const l = c.view.leaves[2];
      c.editor.setBlockKind(l.start, l.start, 9, c.author, Date.now()); c.view.refresh(); c.onLocalChange(); })()""")
    p.wait_for_function("document.querySelectorAll('#bob-editor ul > li').length === 1", timeout=5000)
    s = cdp(p)

    def join():
        p.evaluate("""(() => { const c = tpwc.clients.get('alice'); const l = c.view.leaves[1];
          c.editor.setBlockKind(l.start, l.start, 9, c.author, Date.now()); c.view.refresh(); c.onLocalChange(); })()""")
    before = compose_through(p, s, join)
    eq(leaf(p, 'bob', PARA3)['text'], before[:9] + '日本' + before[9:])
    eq(p.evaluate("document.querySelectorAll('#bob-editor ul > li').length"), 2)
    wait_converged(p)


@test(backends=['wasm'])
def ime_composition_in_a_list_survives_a_peer_adding_items_above(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    # Alice turns the two paragraphs into a bullet list.
    p.evaluate("""(() => { const c = tpwc.clients.get('alice'); const ls = c.view.leaves;
      c.editor.setBlockKind(ls[1].start, ls[2].start, 9, c.author, Date.now()); c.view.refresh(); c.onLocalChange(); })()""")
    p.wait_for_function("document.querySelectorAll('#bob-editor ul > li').length === 2", timeout=5000)
    s = cdp(p)
    a = leaf(p, 'alice', PARA2)['start']
    before = compose_through(p, s, lambda: p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, 'First item\\nSecond item\\n')", {'at': a}))
    eq(leaf(p, 'bob', PARA3)['text'], before[:9] + '日本' + before[9:])
    eq(p.evaluate("[...document.querySelectorAll('#bob-editor ul > li')].map((li) => li.textContent.slice(0, 11))"),
       ['First item', 'Second item', 'Each column', 'Move the 日本'])
    wait_converged(p)


IMAGE = '![dot](data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2224%22%20height%3D%2224%22%2F%3E)'


@test
def ime_composition_beside_an_image_survives_remote_edits(ed):
    """A commit after a remote batch is rebased, and there too text
    composed beside an image has to get a paragraph of its own."""
    p = open_collab(ed.page, ed.backend, 'latency=30')
    last = leaf(p, 'alice', PARA3)
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, a.text)", {'at': last['start'] + last['len'], 'text': '\n' + IMAGE})
    p.wait_for_function("document.querySelectorAll('#bob-editor img.tpw-image').length === 1", timeout=5000)
    wait_converged(p)
    place(p, 'bob', '![dot]', None)
    s = cdp(p)
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    v = p.evaluate("tpwc.clients.get('bob').editor.collabVersion()")
    h = leaf(p, 'alice', 'Collaborating')['start']
    p.evaluate("(a) => tpwc.edit('alice', a.at, a.at, 'Top ')", {'at': h})
    p.wait_for_function(f"tpwc.clients.get('bob').editor.collabVersion() > {v}", timeout=5000)
    p.wait_for_timeout(50)
    assert p.evaluate("!!tpwc.clients.get('bob').view.composing"), 'still composing'
    s.send('Input.insertText', {'text': '日本'})
    eq(texts(p, 'bob')[-2:], [IMAGE, '日本'])
    eq(p.evaluate("document.querySelectorAll('#bob-editor img.tpw-image').length"), 1)
    r = leaf(p, 'bob', '日本')
    eq(p.evaluate("tpwc.clients.get('bob').view.getSelection()")['head'], r['start'] + 2)
    wait_converged(p)
    eq(texts(p, 'alice')[-2:], [IMAGE, '日本'])
    eq(p.evaluate("document.querySelectorAll('#alice-editor img.tpw-image').length"), 1)


@test
def offline_then_online_converges(ed):
    p = open_collab(ed.page, ed.backend, 'latency=50')
    p.evaluate("tpwc.setOffline('bob', true)")
    place(p, 'alice', PARA2, None)
    p.keyboard.type(' Alice online.')
    place(p, 'bob', PARA3, None)
    p.keyboard.type(' Bob offline.')
    p.keyboard.press('Enter')
    p.keyboard.type('Bob new line.')
    time.sleep(0.5)
    assert 'Alice online.' not in leaf(p, 'bob', PARA2)['text']
    assert not p.evaluate('tpwc.converged()')
    eq(p.evaluate("document.getElementById('convergence-badge').textContent"), 'syncing')
    p.evaluate("tpwc.setOffline('bob', false)")
    wait_converged(p)
    eq(texts(p, 'alice'), texts(p, 'bob'))
    assert leaf(p, 'bob', PARA2)['text'].endswith('Alice online.')
    assert 'Bob new line.' in texts(p, 'alice')


@test
def three_clients_converge(ed):
    p = open_collab(ed.page, ed.backend, 'clients=3&latency=150')
    for who, word in (('alice', ' one'), ('bob', ' two'), ('carol', ' three')):
        place(p, who, PARA2, None)
        p.keyboard.type(word)
    wait_converged(p)
    para = leaf(p, 'carol', PARA2)['text']
    for w in ('one', 'two', 'three'):
        assert w in para, para


def take_turns(p, keys, waits):
    """People press their next key in turn, each at the caret they have, with
    a wait after each key: `keys` has the keys of each by name."""
    left = {who: list(k) for who, k in keys.items()}
    i = 0
    while any(left.values()):
        for who, k in left.items():
            if k:
                p.evaluate("(id) => tpwc.clients.get(id).view.focus()", who)
                p.keyboard.press(k.pop(0))
                p.wait_for_timeout(waits[i % len(waits)])
                i += 1


def whole(p, clients, words):
    """Everybody has PARA2 with each of `words`, in one piece, at its end."""
    wait_converged(p)
    para = leaf(p, clients[0], PARA2)['text']
    for who in clients:
        eq(leaf(p, who, PARA2)['text'], para, who)
    tail = para[-sum(map(len, words)):]
    for w in words:
        assert w in tail, f'{w!r} in {tail!r}'


@test
def words_typed_at_one_spot_at_the_same_time_stay_whole(ed):
    p = open_collab(ed.page, ed.backend, 'clients=3&latency=40')
    who = ['alice', 'bob', 'carol']
    # Some letters go before the last ones of the others have come, some after.
    for waits in ([0], [5, 30, 0, 90, 15], [200]):
        for c in who:
            place(p, c, PARA2, None)
        take_turns(p, {'alice': 'One', 'bob': 'Two', 'carol': 'Three'}, waits)
        whole(p, who, ['One', 'Two', 'Three'])


@test
def a_word_corrected_where_a_peer_types_stays_whole(ed):
    p = open_collab(ed.page, ed.backend, 'latency=40')
    who = ['alice', 'bob']
    for waits in ([0], [5, 30, 0, 90, 15], [200]):
        for c in who:
            place(p, c, PARA2, None)
        take_turns(p, {'alice': ['O', 'm', 'Backspace', 'n', 'e'], 'bob': 'Two'}, waits)
        whole(p, who, ['One', 'Two'])


@test
def a_word_undone_and_redone_beside_what_a_peer_typed_goes_on_in_one_piece(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    who = ['alice', 'bob']
    for c in who:
        place(p, c, PARA2, None)
    take_turns(p, {'alice': 'On', 'bob': 'Tw'}, [100])
    wait_converged(p)
    p.evaluate("tpwc.clients.get('alice').view.focus()")
    p.keyboard.press(f'{MOD}+z')
    assert 'On' not in leaf(p, 'alice', PARA2)['text']
    wait_converged(p)
    p.keyboard.press(f'{MOD}+Shift+z')
    p.keyboard.type('e')
    wait_converged(p)
    p.evaluate("tpwc.clients.get('bob').view.focus()")
    p.keyboard.type('o')
    whole(p, who, ['One', 'Two'])


@test
def a_composition_goes_on_the_word_before_it_when_a_peer_types_there(ed):
    p = open_collab(ed.page, ed.backend, 'latency=30')
    place(p, 'bob', PARA2, None)
    p.keyboard.type('Ab')
    wait_converged(p)
    s = cdp(p)
    s.send('Input.imeSetComposition', {'text': 'に', 'selectionStart': 1, 'selectionEnd': 1})
    at = leaf(p, 'alice', PARA2)
    p.evaluate("(at) => tpwc.edit('alice', at, at, 'XY')", at['start'] + at['len'])
    p.wait_for_function("tpwc.clients.get('bob').editor.textContent(0, tpwc.clients.get('bob').editor.len()).includes('XY')", timeout=5000)
    s.send('Input.insertText', {'text': '日本'})
    p.keyboard.type('c')
    whole(p, ['alice', 'bob'], ['Ab日本c', 'XY'])


@test
def the_caret_stays_in_a_paragraph_a_peer_types_in_while_the_focus_is_elsewhere(ed):
    p = open_collab(ed.page, ed.backend, 'latency=20')

    def leave_and_let_bob_type():
        place(p, 'alice', PARA2, None)
        # A button takes the focus and leaves the DOM's selection in the text.
        p.evaluate("""() => {
          const i = document.getElementById('elsewhere') ?? document.body.appendChild(document.createElement('button'));
          i.id = 'elsewhere';
          i.focus();
        }""")
        for ch in 'abc':
            n = leaf(p, 'alice', PARA2)['len']
            at = leaf(p, 'bob', PARA2)['start'] + 8
            p.evaluate("(a) => tpwc.edit('bob', a.at, a.at, a.ch)", {'at': at, 'ch': ch})
            p.wait_for_function("([t, n]) => tpwc.clients.get('alice').view.leaves.find((r) => r.text.startsWith(t)).len > n", arg=[PARA2, n], timeout=5000)
        eq(p.evaluate("document.activeElement.id"), 'elsewhere', 'the focus is left alone')

    leave_and_let_bob_type()
    r = leaf(p, 'alice', PARA2)
    end = r['start'] + r['len']
    eq(p.evaluate("tpwc.clients.get('alice').view.getSelection()"), {'anchor': end, 'head': end})
    # Back as Tab brings it, without the view being told where to go.
    p.evaluate("tpwc.clients.get('alice').view.root.focus()")
    p.wait_for_timeout(100)
    eq(dom_caret(p, 'alice'), end)
    p.keyboard.type('!')
    assert leaf(p, 'alice', PARA2)['text'].endswith('!'), leaf(p, 'alice', PARA2)['text']

    # A click at the start, which is where the browser left the caret.
    leave_and_let_bob_type()
    r = leaf(p, 'alice', PARA2)
    box = p.evaluate("""(at) => {
      const v = tpwc.clients.get('alice').view, d = v.posToDom(at), g = document.createRange();
      g.setStart(d.node, d.offset); g.setEnd(d.node, d.offset + 1);
      const b = g.getBoundingClientRect();
      return { x: b.left + 1, y: b.top + b.height / 2 };
    }""", r['start'])
    p.mouse.click(box['x'], box['y'])
    p.wait_for_timeout(100)
    eq(p.evaluate("tpwc.clients.get('alice').view.getSelection()"), {'anchor': r['start'], 'head': r['start']})
    wait_converged(p)


@test
def undo_after_a_remote_edit_undoes_only_local_text(ed):
    p = open_collab(ed.page, ed.backend, 'latency=50')
    original = leaf(p, 'alice', PARA2)['text']
    place(p, 'alice', PARA2, None)
    # A slow machine would else spread the word over two undo steps.
    p.evaluate("tpwc.clients.get('alice').view.editor.setUndoCoalesceMs(60000)")
    p.keyboard.type(' Hello')
    b = leaf(p, 'bob', PARA2)['start']
    p.evaluate("(a) => tpwc.edit('bob', a.at, a.at, '>> ')", {'at': b})
    p.wait_for_function("tpwc.clients.get('alice').view.leaves.some((r) => r.text.startsWith('>> Each'))", timeout=5000)
    p.keyboard.press(f'{MOD}+z')
    r = leaf(p, 'alice', PARA2)
    eq(r['text'], '>> ' + original, 'the peer text stays, the local typing goes')
    end = r['start'] + r['len']
    eq(p.evaluate("tpwc.clients.get('alice').view.getSelection()"), {'anchor': end, 'head': end}, 'the caret goes back to where the typing was')
    eq(dom_caret(p, 'alice'), end)
    p.keyboard.press(f'{MOD}+Shift+z')
    eq(leaf(p, 'alice', PARA2)['text'], '>> ' + original + ' Hello')
    wait_converged(p)


@test
def backspace_after_an_autoformat_undoes_it_only_until_a_peer_edits(ed):
    p = open_collab(ed.page, ed.backend, 'latency=50')
    original = leaf(p, 'alice', PARA2)['text']
    place(p, 'alice', PARA2, None)
    p.keyboard.type(' **b**')
    p.keyboard.press('Backspace')
    eq(leaf(p, 'alice', PARA2)['text'], original + ' **b**')
    p.keyboard.type(' **c**')
    eq(leaf(p, 'alice', PARA2)['text'], original + ' **b** c')
    b = leaf(p, 'bob', PARA2)['start']
    p.evaluate("(a) => tpwc.edit('bob', a.at, a.at, '>> ')", {'at': b})
    p.wait_for_function("tpwc.clients.get('alice').view.leaves.some((r) => r.text.startsWith('>> Each'))", timeout=5000)
    p.keyboard.press('Backspace')
    eq(leaf(p, 'alice', PARA2)['text'], '>> ' + original + ' **b** ', 'a plain delete')
    wait_converged(p)


@test
def hostile_peer_names_and_colors_stay_inert(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0')
    p.evaluate("""(() => {
      const bob = tpwc.clients.get('bob');
      bob.book.receive({ id: 'mallory', name: '<img src=x onerror="window.__pwned=1">', color: 'red;background:url(javascript:window.__pwned=1)',
                         version: bob.editor.collabVersion(), anchor: 3, head: 3 });
      bob.redraw();
    })()""")
    p.wait_for_function("tpwc.clients.get('bob').cursors.els.has('mallory')")
    got = p.evaluate("""(() => {
      const els = tpwc.clients.get('bob').cursors.els.get('mallory');
      return { imgs: els.box.querySelectorAll('img').length, text: els.flag.textContent, color: els.box.style.getPropertyValue('--tpw-peer'),
               pwned: !!window.__pwned };
    })()""")
    eq(got['imgs'], 0)
    eq(got['text'], '<img src=x onerror="window.__pwned=1">')
    eq(got['color'], '#1a73e8', 'an unsafe color falls back to the default')
    assert not got['pwned']


FUZZ = """async (seed) => {
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const ids = [...tpwc.clients.keys()];
  const words = ['x', 'yz', ' hello ', '\\n', 'Q\\nR', ''];
  for (let k = 0; k < 80; k++) {
    const id = pick(ids);
    const c = tpwc.clients.get(id);
    const r = rnd();
    if (r < 0.08) tpwc.setOffline(id, !c.offline);
    else if (r < 0.16) tpwc.setLatency(id, Math.floor(rnd() * 300));
    else {
      // Edits land inside leaves, as a user's would: never on a sentinel.
      const leaves = c.view.leaves;
      const l = pick(leaves);
      const from = l.start + Math.floor(rnd() * (l.len + 1));
      const to = Math.min(l.start + l.len, from + (rnd() < 0.3 ? Math.floor(rnd() * 5) : 0));
      const text = pick(words);
      if (from === to && !text) continue;
      tpwc.edit(id, from, to, text);
      if (rnd() < 0.3) c.view.setSelection(from);
    }
    await new Promise((res) => setTimeout(res, rnd() * 40));
  }
  for (const id of ids) if (tpwc.clients.get(id).offline) tpwc.setOffline(id, false);
}"""


# The mock's rebase only shifts positions and does not converge under this
# load (even without any view), so the fuzz runs on the core only.
@test(backends=['wasm'])
def fuzzed_concurrent_edits_converge_and_render_the_model(ed):
    p = open_collab(ed.page, ed.backend, 'clients=3&latency=100')
    for seed in (1, 2, 3):
        p.evaluate(FUZZ, seed)
        wait_converged(p, timeout=20000)
        bad = p.evaluate("""(() => {
          const out = [];
          for (const [id, c] of tpwc.clients) {
            for (const r of c.view.leaves) {
              const dom = r.el.textContent;
              if (dom !== r.text) out.push([id, r.text, dom]);
            }
            const n = c.editor.blockCount();
            if (c.view.leaves.length === 0 || n === 0) out.push([id, 'no blocks']);
          }
          return out;
        })()""")
        eq(bad, [], f'seed {seed}: every rendered leaf shows its model text')


TABLE, ROW, CELL = 11, 12, 13


def call(page, client, js):
    """Runs `js`, a function of (editor, author, view), as `client`'s own
    edit: applied to its editor, drawn, and sent like one the view made."""
    return page.evaluate("""([id, fn]) => {
      const c = tpwc.clients.get(id);
      const out = (0, eval)(fn)(c.editor, c.author, c.view);
      c.view.refresh();
      c.onLocalChange();
      return out;
    }""", [client, js])


def dom_text(page, client):
    return page.evaluate("(id) => document.getElementById(id + '-editor').innerText", client)


def table_shape(page, client):
    """What the model holds that no view draws, and each table's depth."""
    return page.evaluate("""([id, TABLE, ROW, CELL]) => {
      const e = tpwc.clients.get(id).editor;
      const all = e.blocks(0, e.blockCount());
      const bad = [];
      const tables = [];
      const up = [];
      all.forEach((b, i) => {
        up.length = b.depth;
        const parent = up.length ? all[up[up.length - 1]].kind : null;
        if (b.kind === TABLE) tables.push(b.depth);
        if (b.kind === TABLE && parent !== null && parent !== CELL) bad.push('table in a text block');
        if (b.kind === ROW && parent !== TABLE) bad.push('row outside a table');
        if (b.kind === CELL && parent !== ROW) bad.push('cell outside a row');
        if (parent === TABLE && b.kind !== ROW) bad.push('block straight in a table');
        if (parent === ROW && b.kind !== CELL) bad.push('block straight in a row');
        up.push(i);
      });
      if (!e.tablesValid()) bad.push('tablesValid() is false');
      return { bad, tables };
    }""", [client, TABLE, ROW, CELL])


# The mock does not send table structure to peers (see its file header), so
# conflicts between two peers' table edits only exist on the core.
@test(backends=['wasm'])
def text_typed_into_a_row_a_peer_deletes_stays_visible_to_both(ed):
    for deleter_rebases in (False, True):
        p = open_collab(ed.page, ed.backend, 'latency=50')
        # A 2x2 table reading W X / Y Z after the last paragraph.
        call(p, 'alice', """(e, a) => {
          const at = e.len();
          e.insertTable(at, 2, 2, a, Date.now());
          const g = e.tableAt(at + 1);
          for (let i = 3; i >= 0; i--) e.applyEdit(g.cells[i].pos, g.cells[i].pos, 'WXYZ'[i], a, Date.now(), -1);
        }""")
        wait_converged(p)
        eq(table_shape(p, 'bob'), {'bad': [], 'tables': [0]})

        # Whoever is offline meanwhile is the one who rebases and repairs.
        away = 'alice' if deleter_rebases else 'bob'
        p.evaluate("(id) => tpwc.setOffline(id, true)", away)
        call(p, 'alice', """(e, a) => {
          const t = e.blocks(0, e.blockCount()).find((b) => b.kind === 11);
          e.tableDeleteRow(t.pos, 0, a, Date.now());
        }""")
        place(p, 'bob', 'W', 1)
        p.keyboard.type('typed', delay=5)
        assert 'typed' not in dom_text(p, 'alice')
        # The other one's edit is on the server before this one returns.
        here = 'bob' if deleter_rebases else 'alice'
        p.wait_for_function("(id) => tpwc.clients.get(id).editor.collabSendable() == null", arg=here, timeout=5000)
        p.evaluate("(id) => tpwc.setOffline(id, false)", away)
        wait_converged(p)

        for who in ('alice', 'bob'):
            # Straight in the TABLE the text would be in the model and on
            # no screen.
            assert 'typed' in dom_text(p, who), f'{who} does not show the typed text'
            eq(table_shape(p, who), {'bad': [], 'tables': [0]}, who)
            # One word in one cell, however many batches it arrived in.
            shown = [r for r in texts(p, who) if 'typed' in r]
            eq(shown, ['typed'], f'{who}: the typing stays together')
            eq(p.evaluate("(id) => tpwc.clients.get(id).view.leaves.find((r) => r.text === 'typed').el.closest('td') !== null", who),
               True, f'{who}: in a table cell')
            # Every leaf the model has is on screen with its text.
            eq(p.evaluate("(id) => tpwc.clients.get(id).view.leaves.filter((r) => r.el.textContent !== r.text).length", who), 0)
        eq(texts(p, 'alice'), texts(p, 'bob'))
        assert 'W' not in texts(p, 'alice') and 'Y' in texts(p, 'alice')


@test(backends=['wasm'])
def a_table_inserted_on_a_paragraph_a_peer_backspaces_keeps_the_text_above_visible(ed):
    p = open_collab(ed.page, ed.backend, 'latency=50')
    # An empty paragraph after the "Each column ..." one.
    place(p, 'alice', PARA2, None)
    p.keyboard.press('Enter')
    wait_converged(p)
    above = leaf(p, 'bob', PARA2)['text']
    assert len(above) > 20, above
    empty = p.evaluate("tpwc.clients.get('alice').view.getSelection().head")
    eq(p.evaluate("(pos) => tpwc.clients.get('bob').view.leaves.find((r) => r.start === pos).text", empty), '')

    p.evaluate("tpwc.setOffline('bob', true)")
    # Alice puts a table on the empty paragraph ...
    p.evaluate("(pos) => { const v = tpwc.clients.get('alice').view; v.focus(); v.setSelection(pos, pos); v.insertTable(2, 2); }", empty)
    # ... while Bob backspaces that paragraph away.
    p.evaluate("(pos) => { const v = tpwc.clients.get('bob').view; v.focus(); v.setSelection(pos, pos); }", empty)
    p.keyboard.press('Backspace')
    eq(leaf(p, 'bob', PARA2)['text'], above)
    p.wait_for_function("tpwc.clients.get('alice').editor.collabSendable() == null", timeout=5000)
    p.evaluate("tpwc.setOffline('bob', false)")
    wait_converged(p)

    for who in ('alice', 'bob'):
        # Inside the paragraph the table would hide all of its text.
        assert above in dom_text(p, who), f'{who} lost the paragraph above the table'
        eq(leaf(p, who, PARA2)['text'], above)
        eq(table_shape(p, who), {'bad': [], 'tables': [0]}, who)
        eq(p.evaluate("(id) => document.querySelectorAll('#' + id + '-editor table').length", who), 1)
        eq(p.evaluate("(id) => tpwc.clients.get(id).view.leaves.filter((r) => r.el.textContent !== r.text).length", who), 0)
    eq(texts(p, 'alice'), texts(p, 'bob'))


def start_server():
    if not os.path.exists(SERVER):
        env = dict(os.environ, SDKROOT=os.environ.get('SDKROOT', '/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk'))
        subprocess.run(['cargo', 'build', '-q', '-p', 'treapwriter-server'], cwd=REPO, env=env, check=True)
    proc = subprocess.Popen([SERVER, '--port', '0', '--web', os.path.join(REPO, 'web')], stdout=subprocess.PIPE, text=True)
    line = proc.stdout.readline()
    m = re.search(r'http://([\d.]+:\d+)', line)
    assert m, f'server said {line!r}'
    return proc, m.group(1)


@test(backends=['wasm'])
def two_pages_over_the_server_converge(ed):
    proc, host = start_server()
    try:
        doc = f'e2e-{int(time.time() * 1000)}'
        q = f'clients=1&ws=ws://{host}/ws&doc={doc}'
        pages = []
        for i, name in enumerate(('Ann', 'Ben')):
            pg = ed.page if i == 0 else ed.page.context.new_page()
            pg.on('pageerror', lambda e: ed.errors.append(str(e)))
            pg.goto(f'http://{host}/dom-collab.html?{q}&author={10 + i}&name={name}')
            pg.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
            pages.append(pg)
        a, b = pages
        a.wait_for_function('tpwc.clients.get("c0").view.leaves.length > 0')
        # Both type at the end of the seed text at the same time.
        a.evaluate("""(() => { const v = tpwc.clients.get('c0').view; v.focus(); const l = v.leaves[v.leaves.length - 1]; v.setSelection(l.start + l.len); })()""")
        b.evaluate("""(() => { const v = tpwc.clients.get('c0').view; v.focus(); const l = v.leaves[0]; v.setSelection(l.start); })()""")
        for k in range(6):
            a.keyboard.type(f'a{k}')
            b.keyboard.type(f'b{k}')
        for pg in pages:
            pg.wait_for_function('tpwc.converged()', timeout=10000)
        ha, hb = a.evaluate('tpwc.hashes()[0]'), b.evaluate('tpwc.hashes()[0]')
        eq(ha, hb, 'both pages hold the same document')
        ta = a.evaluate("tpwc.clients.get('c0').view.leaves.map((r) => r.text).join('\\n')")
        assert 'a0a1a2a3a4a5' in ta and 'b0b1b2b3b4b5' in ta, ta
        # The peer's caret is drawn in each page.
        for pg in pages:
            pg.wait_for_function("tpwc.clients.get('c0').cursors.els.size === 1 && ![...tpwc.clients.get('c0').cursors.els.values()][0].box.hidden", timeout=5000)
        # Ben goes offline, both edit, Ben comes back.
        b.evaluate("tpwc.setOffline('c0', true)")
        a.keyboard.type(' online')
        b.keyboard.type(' offline')
        time.sleep(0.3)
        b.evaluate("tpwc.setOffline('c0', false)")
        for pg in pages:
            pg.wait_for_function('tpwc.converged()', timeout=10000)
        eq(a.evaluate('tpwc.hashes()[0]'), b.evaluate('tpwc.hashes()[0]'))
    finally:
        proc.terminate()
        proc.wait(timeout=5)



@test(backends=['wasm'])
def canvas_collab_ws_page_still_syncs_with_the_dom_page(ed):
    proc, host = start_server()
    try:
        doc = f'e2e-canvas-{int(time.time() * 1000)}'
        canvas = ed.page
        canvas.goto(f'http://{host}/collab-ws.html?doc={doc}&author=20')
        canvas.wait_for_function('window.tpwView && window.tpwTransport && window.tpwTransport.joined', timeout=15000)
        dom = ed.page.context.new_page()
        dom.on('pageerror', lambda e: ed.errors.append(str(e)))
        dom.goto(f'http://{host}/dom-collab.html?clients=1&ws=ws://{host}/ws&doc={doc}&author=21')
        dom.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
        dom.evaluate("""(() => { const v = tpwc.clients.get('c0').view; v.focus(); v.setSelection(v.leaves[0].start); })()""")
        dom.keyboard.type('From the DOM view. ')
        canvas.wait_for_function("tpwEditor.textContent(0, tpwEditor.len()).includes('From the DOM view. ')", timeout=10000)
        canvas.wait_for_function("document.getElementById('sync-badge').textContent === 'in sync with server'", timeout=10000)
        dom.wait_for_function('tpwc.converged()', timeout=10000)
        eq(canvas.evaluate('tpwEditor.docHash()'), dom.evaluate('tpwc.hashes()[0]'))
    finally:
        proc.terminate()
        proc.wait(timeout=5)


@test
def a_phone_shows_one_persons_column_at_a_time(ed):
    ed.page.set_viewport_size({'width': 390, 'height': 800})
    p = open_collab(ed.page, ed.backend, 'latency=20')
    widths = "[...document.querySelectorAll('.collab-client')].map((c) => Math.round(c.getBoundingClientRect().width))"
    eq(p.evaluate(widths), [390, 0])
    place(p, 'alice', 'Each ', 5)
    ed.type('hello ')
    wait_converged(p)
    p.wait_for_timeout(200)
    ed.page.locator('#people button').nth(1).click()
    eq(p.evaluate(widths), [0, 390])
    eq(p.evaluate("[...document.querySelectorAll('#people button')].map((b) => [b.textContent, b.getAttribute('aria-pressed')])"),
       [['Alice', 'false'], ['Bob', 'true']])
    # Alice's caret is drawn where she types, on a page that was not showing.
    p.wait_for_function("""() => {
      const { view } = tpwc.clients.get('bob');
      const leaf = view.leaves.find((r) => r.text.startsWith('Each hello '));
      const mark = document.querySelector('.collab-client.shown .tpw-remote-caret').getBoundingClientRect();
      const at = view._caretRect(leaf, leaf.start + 11);
      return mark.height > 0 && Math.abs(mark.left + 1 - at.left) < 2 && Math.abs(mark.top - at.top) < 2;
    }""", timeout=5000)
    ed.page.set_viewport_size({'width': 1200, 'height': 900})
    eq(p.evaluate(widths), [600, 600])
    assert ed.page.is_hidden('#people')


# A table that a mock peer inserts is plain lines at the other.
@test(backends=['wasm'])
def a_peers_caret_is_never_past_the_table_they_put_it_in(ed):
    p = open_collab(ed.page, ed.backend, 'latency=80')
    place(p, 'alice', 'Each ', 5)
    wait_converged(p)
    p.wait_for_timeout(400)
    # Where bob's page has alice's caret, each time that changes: 'before',
    # 'in' or 'after' the table.
    seen = p.evaluate("""async () => {
      const [alice, bob] = ['alice', 'bob'].map((n) => tpwc.clients.get(n));
      const out = [];
      const look = () => {
        const table = tables(bob)[nth];
        const [peer] = bob.cursors.peers;
        const el = bob.view._leafRowAt(peer.head).el;
        const order = table.contains(el) ? 'in' : table.compareDocumentPosition(el) & 4 ? 'after' : 'before';
        if (out.at(-1) !== order) out.push(order);
      };
      const tables = ({ view }) => [...view.root.querySelectorAll(':scope > table')];
      const before = tables(bob).length;
      alice.view.insertTable(2, 2);
      const nth = tables(alice).findIndex((x) => x.contains(alice.view._leafRowAt(alice.view.sel.head).el));
      const from = performance.now();
      while (performance.now() - from < 900) {
        if (tables(bob).length > before) look();
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      return out;
    }""")
    eq(seen[-1], 'in')
    assert 'after' not in seen, seen


@test
def a_peers_caret_shows_on_the_empty_line_it_is_on(ed):
    p = open_collab(ed.page, ed.backend, 'latency=20')
    place(p, 'alice', 'Each ', 5)
    for key in ('Shift+Enter', 'Shift+Enter', 'ArrowLeft'):
        ed.press(key)
    wait_converged(p)
    p.wait_for_timeout(200)
    y = p.evaluate("""() => {
      const c = tpwc.clients.get('bob');
      const el = c.view.leaves.find((r) => r.text.startsWith('Each ')).el;
      const line = parseFloat(getComputedStyle(el).lineHeight);
      const mark = c.view.root.parentElement.querySelector('.tpw-remote-caret').getBoundingClientRect();
      return (mark.top + mark.height / 2 - el.getBoundingClientRect().top) / line;
    }""")
    assert 1 < y < 2, f'on line {y:.2f}'


@test(backends=['wasm'])
def typing_goes_on_while_a_long_time_offline_is_caught_up_on(ed):
    proc, host = start_server()
    try:
        doc = f'e2e-back-{int(time.time() * 1000)}'
        pages = []
        for i in range(2):
            pg = ed.page if i == 0 else ed.page.context.new_page()
            pg.on('pageerror', lambda e: ed.errors.append(str(e)))
            pg.goto(f'http://{host}/dom-collab.html?clients=1&ws=ws://{host}/ws&doc={doc}&author={10 + i}')
            pg.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
            pages.append(pg)
        a, b = pages
        b.wait_for_function('tpwc.converged()', timeout=10000)
        b.evaluate("tpwc.setOffline('c0', true)")
        # A key a batch from one, and edits all over from the other.
        a.evaluate("""async () => {
          const c = tpwc.clients.get('c0'), e = c.editor;
          for (let i = 0; i < 600; i++) {
            const all = e.blocks(0, e.blockCount()), at = all[i % all.length].pos;
            c.view.applyUntracked((core) => core.applyEdit(at, at, 'p', 10, i * 1000));
            c.transport.submit();
            if (i % 50 === 0) await new Promise((r) => setTimeout(r));
          }
        }""")
        a.wait_for_function('tpwc.converged()', timeout=30000)
        b.evaluate("""() => {
          const { view } = tpwc.clients.get('c0');
          view.focus();
          for (let i = 0; i < 300; i++) {
            view.setSelection(view.leaves[i % view.leaves.length].start + 1);
            view.root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: 'o', bubbles: true, cancelable: true }));
          }
          const last = view.leaves[view.leaves.length - 1];
          view.setSelection(last.start + last.len);
        }""")
        b.evaluate("""() => {
          const c = tpwc.clients.get('c0'), receive = c.view.applyRemote;
          window.turns = 0;
          c.view.applyRemote = function (...args) { window.turns++; return receive.apply(this, args); };
        }""")
        b.evaluate("tpwc.setOffline('c0', false)")
        word = 'written while the rest came in'
        b.keyboard.type(word, delay=5)
        for pg in pages:
            pg.wait_for_function('tpwc.converged()', timeout=30000)
        eq(a.evaluate('tpwc.hashes()[0]'), b.evaluate('tpwc.hashes()[0]'))
        for pg in pages:
            assert word in pg.evaluate("tpwc.clients.get('c0').view.leaves.map((r) => r.el.textContent).join('|')")
        assert 1 < b.evaluate('turns') < 500, f"drawn {b.evaluate('turns')} times"
        # What was typed is undone in one piece, and nobody else's goes with it.
        b.keyboard.press(f'{MOD}+z')
        b.wait_for_function('(w) => !tpwc.clients.get("c0").view.leaves.some((r) => r.text.includes(w))', arg=word[-6:], timeout=5000)
        eq(b.evaluate("tpwc.clients.get('c0').view.leaves.map((r) => r.text).join('').split('p').length") >= 600, True)
    finally:
        proc.terminate()
        proc.wait(timeout=5)


CATCH_UP = """({ text, seed, together }) => {
  const { view, editor } = tpw;
  const peer = new editor.constructor();
  peer.load(text, 1);
  let s = seed * 7919 + 1;
  const rand = (n) => ((s = (s * 48271) % 0x7fffffff) % n);
  const now = Date.now;
  let clock = 1e6;
  Date.now = () => clock;
  try {
    const type = (inputType, data = null) => view.root.dispatchEvent(new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true }));
    const place = (e) => e.pos + rand(e.text.length + 1);
    const line = (e) => { const all = e.blocks(0, e.blockCount()).filter((b) => b.kind < 11); return all[rand(all.length)]; };
    // The user's own, not sent yet.
    for (let i = 0; i < 40; i++) {
      clock += [90, 2000][rand(2)];
      const what = rand(12);
      if (what < 3) { const a = place(line(editor)); view.setSelection(a, rand(3) ? a : place(line(editor))); }
      else if (what < 8) for (const ch of ['ab', 'word ', 'q'][rand(3)]) type('insertText', ch);
      else if (what === 8) type('deleteContentBackward');
      else if (what === 9) type('insertParagraph');
      else if (what === 10) view.toggleMark(1);
      else view.undo();
    }
    // A peer's, a batch each.
    const batches = [];
    for (let i = 0; i < 40; i++) {
      const at = place(line(peer));
      const what = rand(3) ? 9 + rand(3) : rand(14);
      if (what < 9) peer.applyEdit(at, at, 'xyz'[rand(3)], 9, clock);
      else if (what < 11) peer.applyEdit(at, Math.min(at + rand(6), peer.len() - 1), '', 9, clock);
      else if (what === 11) peer.applyEdit(at, at, '\\n', 9, clock);
      else if (what === 12) peer.setBlockKind(at, at, rand(4), 9, clock);
      else peer.insertTable(at, 1, 2, 9, clock);
      const sent = peer.collabSendable();
      if (!sent) continue;
      batches.push(sent.batch);
      peer.collabReceive(sent.batch, true, new Uint32Array());
    }
    const extra = [2, 9, 30];
    let mapped = extra;
    if (together) mapped = view.applyRemote(batches, false, extra);
    else for (const b of batches) mapped = view.applyRemote(b, false, mapped);
    const state = () => [editor.docHash(), JSON.stringify(view.getSelection()), view.leaves.map((r) => r.el.textContent).join('|')];
    const out = [batches.length, mapped, JSON.stringify(editor.collabPending()), state()];
    for (const step of ['undo', 'redo']) {
      for (let i = 0; i < 60; i++) {
        view[step]();
        out.push(state());
      }
    }
    return out;
  } finally {
    Date.now = now;
  }
}"""


@test(backends=['wasm'])
def many_batches_taken_in_at_once_leave_what_one_at_a_time_does(ed):
    img = '![a](data:image/gif;base64,R0lGODlhAQABAAAAACw=)'
    text = '\n'.join(img if i % 3 == 1 else f'{i} words' for i in range(8))
    for seed in SEEDS:
        ends = []
        for together in (False, True):
            ed.open()
            load(ed, text)
            ends.append(ed.js(CATCH_UP, {'text': text, 'seed': seed, 'together': together}))
        one, all_ = ends
        assert one[0] > 20
        for i, (x, y) in enumerate(zip(one, all_)):
            eq(y, x, f'seed {seed}, step {i}')


if __name__ == '__main__':
    run()
