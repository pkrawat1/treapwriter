"""Requirement 8: undo and redo put the selection back where it makes sense."""
from harness import test, eq, run, BASE, MOD


@test
def undo_restores_replaced_selection(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 7)
    ed.type('Dots')
    ed.press('Mod+z')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list')
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + 7}, 'undo re-selects the replaced text')
    eq(ed.dom_sel(), ed.sel())
    ed.press('Mod+Shift+z')
    eq(ed.sel(), {'anchor': r['start'] + 4, 'head': r['start'] + 4}, 'redo puts the caret after the new text')


@test
def undo_after_backspace_join(ed):
    ed.open()
    b = ed.leaf('Enter continues')
    ed.caret('Enter continues', 0)
    ed.press('Backspace')
    ed.press('Backspace')
    ed.press('Mod+z')
    ed.press('Mod+z')
    # The mock keeps block kinds out of its undo history.
    if ed.backend == 'wasm':
        eq(ed.leaf('Enter continues')['kind'], 9)
    eq(ed.sel()['head'], b['start'], 'the caret is back at the start of the restored block')


@test
def undo_mark_keeps_selection(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 7)
    ed.press('Mod+b')
    ed.caret('Numbered', 0)
    ed.press('Mod+z')
    eq(ed.js("document.querySelectorAll('#editor ul strong').length"), 0)
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + 7}, 'undoing a mark re-selects its range')


@test
def undo_paste_and_cut(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 8)
    ed.js("""() => document.getElementById('editor').dispatchEvent(
      new ClipboardEvent('cut', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true }))""")
    ed.caret('Numbered', 0)
    ed.js("""() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'P1\\nP2 ');
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    n = ed.leaf('P2 Numbered')
    ed.press('Mod+z')
    nb = ed.leaf('Numbered')
    eq(ed.sel(), {'anchor': nb['start'], 'head': nb['start']}, 'undoing a paste puts the caret where it was pasted')
    ed.press('Mod+z')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list')
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + 8}, 'undoing a cut re-selects the cut text')
    ed.press('Mod+Shift+z')
    ed.press('Mod+Shift+z')
    eq(ed.sel()['head'], n['start'] + 3)


@test
def undo_coalesces_typing_like_the_core(ed):
    ed.open()
    ed.caret('Numbered', 0)
    ed.type('abc def')
    ed.press('Mod+z')
    eq(ed.leaf('Numbered')['text'], 'Numbered items count themselves', 'one undo removes the typed run')
    eq(ed.sel()['head'], ed.leaf('Numbered')['start'])


@test
def an_edit_that_changes_nothing_does_not_shift_the_undo_selections(ed):
    """One selection is kept per undo step of the core, which makes none for
    a colour the text already has, a link rule that matches again or a redo
    with nothing to redo, though each can end a typing run."""
    def green():
        ed.js("async () => (await import('/src/dom/formatting.js')).setStyle(tpw.view, 'color', '#00aa00')")

    def same_colour():
        r = ed.leaf('Bullets')
        ed.select(r['start'], r['start'] + 5)
        green()
        green()

    def link_rule_again():
        ed.caret('Bullets', None)
        ed.type(' www.example.com ')
        ed.press('Backspace')
        ed.type(' yes')

    def empty_redo():
        ed.caret('Bullets', None)
        ed.type('b')
        ed.press('Mod+Shift+z')
        ed.type('c')

    for act in (same_colour, link_rule_again, empty_redo):
        ed.open('sample=formatting')
        at = ed.leaf('Numbered')['start']
        ed.caret('Numbered', 0)
        ed.type('a')
        act()
        records = ed.js('tpw.view.history.done.length')
        presses = 0
        while ed.js('tpw.view.canUndo()'):
            ed.press('Mod+z')
            presses += 1
        eq(records, presses, act.__name__)
        eq(ed.sel(), {'anchor': at, 'head': at}, act.__name__)


def buttons(ed):
    """[undo, redo] as the page shows them: True when they can be pressed."""
    return ed.js("['undo-btn', 'redo-btn'].map((id) => !document.getElementById(id).disabled)")


@test
def a_fresh_page_has_nothing_to_undo(ed):
    ed.open()
    eq(buttons(ed), [False, False])
    eq(ed.js('[tpw.view.canUndo(), tpw.view.canRedo()]'), [False, False])
    before = ed.leaves()
    ed.caret('Type anywhere', 4)
    for _ in range(3):
        ed.press('Mod+z')
    eq(ed.leaves(), before, 'Cmd+Z on a fresh page leaves the seed alone')
    ed.type('a')
    eq(buttons(ed), [True, False])
    ed.press('Mod+z')
    eq(ed.leaves(), before)
    eq(buttons(ed), [False, True])
    ed.page.click('#redo-btn')
    eq(ed.leaf('Typea')['text'][:6], 'Typea ')
    eq(buttons(ed), [True, False])
    ed.page.click('#undo-btn')
    eq(ed.leaves(), before)
    eq(buttons(ed), [False, True])
    # A new edit drops the redo.
    ed.press('Mod+a')
    ed.press('Mod+b')
    eq(buttons(ed), [True, False])


@test
def pressing_a_disabled_button_keeps_the_caret_in_the_text(ed):
    ed.open()
    pos = ed.caret('Type anywhere', 4)
    for button in ('#undo-btn', '#redo-btn', '[data-cmd=outdent]'):
        assert ed.js("(s) => document.querySelector(s).disabled", button), button
        box = ed.page.locator(button).bounding_box()
        ed.page.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        eq(ed.js('document.activeElement.id'), 'editor', button)
        eq(ed.sel(), {'anchor': pos, 'head': pos}, button)
    ed.type('b')
    eq(ed.leaf('Type')['text'][:6], 'Typeb ')


@test
def nobody_can_undo_the_collab_pages_seed(ed):
    q = '?backend=mock' if ed.backend == 'mock' else ''
    ed.page.goto(f'{BASE}/dom-collab.html{q}')
    ed.page.wait_for_function('window.tpwc && window.tpwc.ready && tpwc.converged()', timeout=15000)
    read = """() => [...tpwc.clients.values()].map((c) => {
      const e = c.editor;
      return e.blocks(0, e.blockCount()).map((b) => [b.kind, b.text, b.spans]);
    })"""
    before = ed.js(read)
    assert any(m for _, _, spans in before[0] for _, _, m, *_ in spans), 'the seed has a bold run'
    for client in ('alice', 'bob'):
        ed.js("(id) => { const v = tpwc.clients.get(id).view; v.focus(); v.setSelection(v.leaves[0].start, v.leaves[0].start); }", client)
        for _ in range(4):
            ed.press('Mod+z')
    ed.page.wait_for_timeout(400)
    eq(ed.js(read), before)
    eq(ed.js("tpwc.converged()"), True)


@test
def undo_after_a_peer_deleted_later_typing_puts_the_caret_where_the_text_was(ed):
    """Alice types FIRST in one paragraph and SECOND in the next, and Bob
    deletes the second paragraph's text. The core drops the entry for SECOND,
    so Alice's next undo is FIRST's and must restore FIRST's selection."""
    q = '&'.join(x for x in ['backend=mock' if ed.backend == 'mock' else '', 'latency=30'] if x)
    p = ed.page
    p.goto(f'{BASE}/dom-collab.html?{q}')
    p.wait_for_function('window.tpwc && window.tpwc.ready && tpwc.converged()', timeout=15000)
    leaf = """(a) => {
      const r = tpwc.clients.get(a.client).view.leaves.find((r) => r.text.includes(a.text));
      return r ? { start: r.start, len: r.len, text: r.text } : null;
    }"""
    end_of = lambda client, text: (lambda r: r['start'] + r['len'])(p.evaluate(leaf, {'client': client, 'text': text}))
    place = "(a) => { const v = tpwc.clients.get('alice').view; v.focus(); v.setSelection(a.pos, a.pos); }"
    sel = "tpwc.clients.get('alice').view.getSelection()"

    first_at = end_of('alice', 'Each ')
    p.evaluate(place, {'pos': first_at})
    p.keyboard.type('FIRST')
    p.evaluate(place, {'pos': end_of('alice', 'Move the')})
    p.keyboard.type('SECOND')
    p.wait_for_function("tpwc.converged() && tpwc.clients.get('bob').view.leaves.some((r) => r.text.endsWith('SECOND'))", timeout=5000)
    third = p.evaluate(leaf, {'client': 'bob', 'text': 'SECOND'})
    p.evaluate("(a) => tpwc.edit('bob', a.from, a.to, '')", {'from': third['start'], 'to': third['start'] + third['len']})
    p.wait_for_function("tpwc.converged() && !tpwc.clients.get('alice').view.leaves.some((r) => r.text.includes('SECOND'))", timeout=5000)

    p.keyboard.press(f'{MOD}+z')
    assert not p.evaluate(leaf, {'client': 'alice', 'text': 'FIRST'}), 'the undo took FIRST'
    eq(end_of('alice', 'Each '), first_at)
    eq(p.evaluate(sel), {'anchor': first_at, 'head': first_at}, 'the caret is where FIRST was')
    p.keyboard.press(f'{MOD}+Shift+z')
    assert p.evaluate(leaf, {'client': 'alice', 'text': 'FIRST'}), 'the redo brought FIRST back'
    eq(p.evaluate(sel), {'anchor': first_at + 5, 'head': first_at + 5}, 'the caret is after FIRST')
    p.keyboard.press(f'{MOD}+z')
    p.keyboard.press(f'{MOD}+z')
    eq(p.evaluate(sel), {'anchor': first_at, 'head': first_at}, 'nothing older moved the caret')
    p.wait_for_function('tpwc.converged()', timeout=5000)


@test
def undo_skips_a_hosts_untracked_edit_and_keeps_the_caret_on_its_text(ed):
    ed.open()
    r = ed.leaf('Type')
    end = ed.caret('Type', None)
    ed.type(' xyz')
    # The host stamps the paragraph while the user is still in it.
    ed.js("(a) => tpw.view.applyUntracked((e) => { e.applyEdit(a.at, a.at, a.text, 0, Date.now()); })",
          {'at': r['start'], 'text': '\U0001F600[auto] '})
    eq(ed.leaf('\U0001F600[auto] Type')['text'], '\U0001F600[auto] ' + r['text'] + ' xyz')
    eq(ed.sel(), {'anchor': end + 13, 'head': end + 13}, 'the caret stayed after the typed text')
    eq(ed.dom_sel(), ed.sel())
    ed.type('!')
    eq(ed.leaf('\U0001F600[auto] Type')['text'], '\U0001F600[auto] ' + r['text'] + ' xyz!')

    # One press: the stamp landed outside the typing run, so it goes on.
    ed.press('Mod+z')
    eq(ed.leaf('\U0001F600[auto] Type')['text'], '\U0001F600[auto] ' + r['text'], 'the typing went, the stamp stayed')
    eq(ed.sel(), {'anchor': end + 9, 'head': end + 9}, 'the caret is where the typing began')
    eq(ed.js('tpw.view.canUndo()'), False)
    ed.press('Mod+Shift+z')
    eq(ed.leaf('\U0001F600[auto] Type')['text'], '\U0001F600[auto] ' + r['text'] + ' xyz!')
    eq(ed.sel(), {'anchor': end + 14, 'head': end + 14})


@test
def an_untracked_edit_that_throws_is_still_shown(ed):
    ed.open()
    r = ed.leaf('Type')
    ed.caret('Type', 4)
    ed.js("(() => { const was = tpw.view.onChange; window.changes = 0; tpw.view.onChange = (c) => { window.changes++; was(c); }; })()")
    threw = ed.js("""(at) => {
      try {
        tpw.view.applyUntracked((e) => { e.applyEdit(at, at, 'HOST', 0, Date.now()); throw new Error('host'); });
      } catch (err) { return err.message; }
    }""", ed.leaf('Bullets')['start'])
    eq(threw, 'host', 'the host hears of its own error')
    eq(ed.js("tpw.view.leaves.find((l) => l.text.startsWith('HOSTBullets')).el.textContent"), ed.leaf('HOSTBullets')['text'])
    eq(ed.js('window.changes'), 1)
    ed.type('Q')
    eq(ed.leaf('TypeQ')['text'], 'TypeQ' + r['text'][4:], 'the caret stayed on its text')


if __name__ == '__main__':
    run()
