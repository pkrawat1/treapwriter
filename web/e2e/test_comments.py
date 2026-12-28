"""Comment threads in the DOM view: add on a selection with Mod-Alt-M, the
highlight and margin card, focusing either from the other, replies, resolve,
delete as one undo step, overlap, layout through edits and virtualization,
copy and paste not carrying ids, and two editors syncing threads."""
import json

from harness import test, eq, run, BASE, MOD


def open_collab(page, backend):
    page.goto(f'{BASE}/dom-collab.html' + ('?backend=mock' if backend == 'mock' else ''))
    page.wait_for_function('window.tpwc && window.tpwc.ready', timeout=15000)
    page.wait_for_function('tpwc.converged()', timeout=10000)


def leaf(page, client, prefix):
    row = page.evaluate("""(a) => {
      const r = tpwc.clients.get(a.client).view.leaves.find((r) => r.text.includes(a.prefix));
      return r ? { start: r.start, len: r.len } : null;
    }""", {'client': client, 'prefix': prefix})
    assert row, f'{client}: no leaf with {prefix!r}'
    return row


def place(page, client, prefix, off, head):
    r = leaf(page, client, prefix)
    page.evaluate("(a) => { const v = tpwc.clients.get(a.client).view; v.focus(); v.setSelection(a.pos, a.end); }",
                  {'client': client, 'pos': r['start'] + off, 'end': r['start'] + head})


def wait_converged(page):
    page.wait_for_function('tpwc.converged()', timeout=15000)

PASTE = """(a) => {
  const dt = new DataTransfer();
  if (a.html) dt.setData('text/html', a.html);
  if (a.text) dt.setData('text/plain', a.text);
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  document.getElementById('editor').dispatchEvent(ev);
}"""

COPY = """() => {
  const dt = new DataTransfer();
  document.getElementById('editor').dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
  return { html: dt.getData('text/html'), text: dt.getData('text/plain') };
}"""

# [[length, marks, attrs]] of the leaf starting with a.text, from the core.
COMMENT_RUNS = """(a) => {
  const row = tpw.view.leaves.find((r) => r.text.startsWith(a));
  const e = tpw.editor;
  return e.blocks(row.idx, row.idx + 1)[0].spans.map((s) => [s[0], s[3]?.comment ?? null]);
}"""

FIRST = 'This page edits real DOM text'


def settle(ed):
    ed.js("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")


def add_comment(ed, prefix, off, length, body, via_key=True):
    r = ed.leaf(prefix)
    ed.select(r['start'] + off, r['start'] + off + length)
    if via_key:
        ed.kb.press(f'{MOD}+Alt+KeyM')
    else:
        ed.page.click('#comment-btn')
    ed.page.wait_for_selector('.tpw-cc-new', state='visible')
    ed.page.fill('.tpw-cc-new', body)
    ed.page.click('.tpw-cc-submit')
    ed.page.wait_for_selector(f'.tpw-comment-card:has-text("{body}")')
    settle(ed)
    return ed.js('tpw.comments.active')


def cards(ed):
    return ed.js("""[...document.querySelectorAll('.tpw-comment-card[data-thread]')].map((c) => {
      const r = c.getBoundingClientRect();
      return { id: c.dataset.thread, top: r.top, bottom: r.bottom, left: r.left, right: r.right, active: c.classList.contains('tpw-active'), text: c.textContent };
    })""")


def spans(ed, tid=None):
    return ed.js("""(id) => [...document.querySelectorAll('#editor .tpw-comment')]
      .filter((s) => !id || s.dataset.comment.split(' ').includes(id))
      .map((s) => ({ text: s.textContent, on: s.classList.contains('tpw-comment-on'), active: s.classList.contains('tpw-comment-active'), top: s.getBoundingClientRect().top }))""", tid) \
        if tid else ed.js("""() => [...document.querySelectorAll('#editor .tpw-comment')]
      .map((s) => ({ text: s.textContent, on: s.classList.contains('tpw-comment-on'), active: s.classList.contains('tpw-comment-active'), top: s.getBoundingClientRect().top }))""")


def no_overlap(cs):
    cs = sorted(cs, key=lambda c: c['top'])
    for a, b in zip(cs, cs[1:]):
        assert b['top'] >= a['bottom'] - 0.5, f'cards overlap: {a} {b}'


@test
def shortcut_adds_a_comment_with_highlight_and_aligned_card(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'first thought')
    assert tid, 'the new thread is focused'
    sp = [s for s in spans(ed) if s['on']]
    eq([s['text'] for s in sp], ['page'])
    (card,) = cards(ed)
    assert abs(card['top'] - sp[0]['top']) <= 2, (card, sp)
    assert card['active']
    runs = ed.js(COMMENT_RUNS, FIRST[:5])
    eq([r for r in runs if r[1]], [[4, tid]])
    # The anchor is in the document, the text is in the store only.
    assert 'first thought' not in ed.js('tpw.editor.textContent ? tpw.editor.textContent() : ""')
    eq(ed.js(f"tpw.comments.store.get('{tid}').text"), 'first thought')
    ed.press('Escape')


@test
def toolbar_button_follows_the_selection(ed):
    ed.open()
    ed.caret(FIRST, 3)
    assert ed.js("document.getElementById('comment-btn').disabled")
    tid = add_comment(ed, FIRST, 0, 4, 'via button', via_key=False)
    assert tid
    assert not ed.js("document.getElementById('comment-btn').disabled") or ed.sel()['anchor'] == ed.sel()['head']


@test
def clicking_anchor_focuses_thread_and_back(ed):
    ed.open()
    a = add_comment(ed, FIRST, 0, 4, 'on This')
    b = add_comment(ed, 'Some words are', 0, 4, 'on Some') if ed.js("tpw.view.leaves.some((r) => r.text.startsWith('Some words are'))") else None
    if b is None:
        # The demo's second paragraph starts differently; pick any other leaf.
        other = ed.js("tpw.view.leaves.find((r) => r.text.length > 20 && !r.text.startsWith('This page'))?.text.slice(0, 12)")
        b = add_comment(ed, other, 0, 4, 'on other')
    eq([c['active'] for c in sorted(cards(ed), key=lambda c: c['top'])].count(True), 1)
    # Click the first highlighted word: its card takes over.
    ed.js("document.querySelector('#editor .tpw-comment-on').scrollIntoView({block: 'center'})")
    box = ed.js("(() => { const r = document.querySelector('#editor .tpw-comment-on').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()")
    ed.page.mouse.click(box[0], box[1])
    settle(ed)
    eq(ed.js('tpw.comments.active'), a)
    eq([c['id'] for c in cards(ed) if c['active']], [a])
    assert any(s['active'] for s in spans(ed, a))
    # Click the other card (on its text, not a button): the anchor takes over.
    ed.page.click(f'.tpw-comment-card[data-thread="{b}"] .tpw-cc-body')
    settle(ed)
    eq(ed.js('tpw.comments.active'), b)
    assert any(s['active'] for s in spans(ed, b)) and not any(s['active'] for s in spans(ed, a))
    ed.press('Escape')


@test
def an_answer_from_a_peer_does_not_scroll_back_to_its_card(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'question')
    ed.js("(() => { const v = tpw.view, at = tpw.editor.len(); v.applyUntracked((e) => e.applyEdit(at, at, '\\nmore'.repeat(120), 2, 0, -1)); })()")
    settle(ed)
    ed.js("document.querySelector('.tpw-cc-resolve').focus()")
    # They read on with the wheel while the keyboard stays on the card.
    ed.js("tpw.view.scroller.scrollTop = 1200")
    settle(ed)
    ed.js(f"tpw.comments.store.reply('{tid}', {{ author: {{ id: 'p', name: 'Peer' }}, text: 'an answer' }})")
    settle(ed)
    eq(ed.js(f"tpw.comments.store.get('{tid}').replies.length"), 1)
    eq(ed.js("[tpw.view.scroller.scrollTop, Boolean(document.activeElement.closest('.tpw-comment-card'))]"), [1200, True])


@test
def reply_resolve_and_reopen(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'question')
    ed.page.fill(f'.tpw-comment-card[data-thread="{tid}"] .tpw-cc-reply-input', 'an answer')
    ed.page.press(f'.tpw-comment-card[data-thread="{tid}"] .tpw-cc-reply-input', f'{MOD}+Enter')
    ed.page.wait_for_selector(f'.tpw-comment-card[data-thread="{tid}"] .tpw-cc-reply:has-text("an answer")')
    eq(ed.js(f"tpw.comments.store.get('{tid}').replies.length"), 1)
    ed.page.click(f'.tpw-comment-card[data-thread="{tid}"] .tpw-cc-resolve')
    settle(ed)
    eq(cards(ed), [], 'a resolved thread leaves the panel')
    assert not any(s['on'] for s in spans(ed)), 'and its highlight is gone'
    eq([r[1] for r in ed.js(COMMENT_RUNS, FIRST[:5]) if r[1]], [tid], 'the anchor stays in the document')
    ed.page.click('.tpw-cc-toggle')
    settle(ed)
    eq(len(cards(ed)), 1)
    ed.page.click(f'.tpw-comment-card[data-thread="{tid}"] .tpw-cc-resolve')
    settle(ed)
    assert any(s['on'] for s in spans(ed)), 'reopening brings the highlight back'


@test
def delete_is_one_undo_step_and_undo_restores_the_thread(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 0, 4, 'outer')
    # A second comment inside the first, so delete crosses several runs.
    other = add_comment(ed, FIRST, 1, 2, 'inner')
    ed.page.click(f'.tpw-comment-card[data-thread="{tid}"] .tpw-cc-delete')
    settle(ed)
    eq([c['id'] for c in cards(ed)], [other])
    eq([r[1] for r in ed.js(COMMENT_RUNS, FIRST[:5]) if r[1]], [other])
    ed.js('tpw.view.focus()')
    ed.js('tpw.view.undo()')
    settle(ed)
    eq(sorted(c['id'] for c in cards(ed)), sorted([tid, other]), 'one undo brings the comment and its card back')
    eq(''.join(s['text'] for s in spans(ed, tid) if s['on']), 'This')
    ed.js('tpw.view.redo()')
    settle(ed)
    eq([c['id'] for c in cards(ed)], [other])


@test
def overlapping_comments_both_show_and_cards_do_not_overlap(ed):
    ed.open()
    a = add_comment(ed, FIRST, 0, 12, 'wide')
    b = add_comment(ed, FIRST, 5, 12, 'overlaps the tail')
    runs = ed.js(COMMENT_RUNS, FIRST[:5])
    assert any(r[1] == f'{a} {b}' for r in runs), runs
    cs = cards(ed)
    eq(len(cs), 2)
    no_overlap(cs)
    # Removing one keeps the other on its part of the text.
    ed.page.click(f'.tpw-comment-card[data-thread="{a}"] .tpw-cc-delete')
    settle(ed)
    eq({r[1] for r in ed.js(COMMENT_RUNS, FIRST[:5]) if r[1]}, {b})


@test
def a_button_on_a_card_works_at_the_speed_of_a_hand(ed):
    """Pressing one makes its thread the active one, which moves the cards."""
    ed.open()
    a = add_comment(ed, FIRST, 0, 12, 'wide')
    b = add_comment(ed, FIRST, 5, 12, 'overlaps the tail')
    for tid, button in ((a, 'resolve'), (b, 'delete')):
        # The other one's button, so the press changes which thread is active.
        ed.js("(id) => tpw.comments.setActive(id)", b if tid == a else a)
        settle(ed)
        x, y = ed.js("""([id, button]) => {
          const r = document.querySelector(`.tpw-comment-card[data-thread="${id}"] .tpw-cc-${button}`).getBoundingClientRect();
          return [r.x + r.width / 2, r.y + r.height / 2];
        }""", [tid, button])
        if button == 'resolve':
            # Shown, a resolved thread stays in the way of the other.
            ed.js('tpw.comments.showResolved = true')
        ed.page.mouse.move(x, y)
        ed.page.mouse.down()
        ed.page.wait_for_timeout(120)
        ed.page.mouse.up()
        settle(ed)
        eq(ed.js(f"(id) => Boolean(tpw.comments.store.threads.get(id).{'resolved' if button == 'resolve' else 'deleted'})", tid), True, button)
    # The cards are free to move again.
    eq(ed.js('tpw.comments._margin.pressed'), False)
    eq([c['id'] for c in cards(ed)], [a])


@test
def cards_follow_the_text_after_the_browsers_own_menu_opened_on_one(ed):
    """On a Mac a page hears nothing of the release that ends such a press."""
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'about the page')
    top = lambda: ed.js("(id) => document.querySelector(`.tpw-comment-card[data-thread=\"${id}\"]`).getBoundingClientRect().top", tid)
    for button, ctrl in ((2, 'false'), (0, 'true')):
        settle(ed)
        before = top()
        ed.js(f"""(id) => {{
          const card = document.querySelector(`.tpw-comment-card[data-thread="${{id}}"]`);
          for (const type of ['pointerdown', 'contextmenu']) {{
            card.dispatchEvent(new PointerEvent(type, {{ bubbles: true, cancelable: true, button: {button}, ctrlKey: {ctrl} }}));
          }}
        }}""", tid)
        ed.caret(FIRST)
        for _ in range(3):
            ed.press('Enter')
        settle(ed)
        assert top() > before + 30, (button, before, top())


@test
def cards_follow_edits_scroll_and_resize(ed):
    ed.open()
    a = add_comment(ed, FIRST, 5, 4, 'moves with text')
    top0 = spans(ed, a)[0]['top']
    # Lines typed above push the anchor down; the card follows.
    ed.caret(FIRST, 0)
    for _ in range(6):
        ed.press('Enter')
    settle(ed)
    sp = [s for s in spans(ed, a) if s['on']][0]
    assert sp['top'] > top0 + 50, (sp, top0)
    (card,) = cards(ed)
    assert abs(card['top'] - sp['top']) <= 2, (card, sp)
    # Scrolling moves both together (the panel scrolls with the page).
    ed.js("document.getElementById('scroller').scrollTop = 40")
    settle(ed)
    (card,) = cards(ed)
    sp = [s for s in spans(ed, a) if s['on']][0]
    assert abs(card['top'] - sp['top']) <= 2, (card, sp)
    # A narrow window keeps the panel inside the scroller: no horizontal scroll.
    ed.page.set_viewport_size({'width': 900, 'height': 900})
    settle(ed)
    over = ed.js("(() => { const s = document.getElementById('scroller'); return s.scrollWidth - s.clientWidth; })()")
    assert over <= 1, over
    (card,) = cards(ed)
    assert ed.js("document.getElementById('scroller').getBoundingClientRect().right") >= card['right'] - 1


@test
def many_comments_on_one_line_stack_in_order(ed):
    ed.open()
    ids = [add_comment(ed, FIRST, i * 6, 4, f'note {i}') for i in range(4)]
    cs = cards(ed)
    eq(len(cs), 4)
    no_overlap(cs)
    eq([c['id'] for c in sorted(cs, key=lambda c: c['top'])], ids)
    # Focusing the last one keeps it on its anchor and moves the rest around it.
    ed.page.click(f'.tpw-comment-card[data-thread="{ids[2]}"] .tpw-cc-body')
    settle(ed)
    cs = cards(ed)
    no_overlap(cs)
    eq([c['id'] for c in sorted(cs, key=lambda c: c['top'])], ids)


@test
def copy_and_paste_never_carry_comment_ids(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'secret thread')
    r = ed.leaf(FIRST)
    ed.select(r['start'], r['start'] + 20)
    out = ed.js(COPY)
    assert 'page' in out['text']
    assert tid not in out['html'] and 'comment' not in out['html'].lower(), out['html']
    # Paste that copy at the end of the document.
    last = ed.js("tpw.view.leaves[tpw.view.leaves.length - 1].start + tpw.view.leaves[tpw.view.leaves.length - 1].len")
    ed.select(last, last)
    ed.js(PASTE, {'html': out['html'], 'text': out['text']})
    settle(ed)
    marks = ed.js(f"""(() => {{
      const n = tpw.editor.blockCount();
      return tpw.editor.blocks(0, n).flatMap((b) => b.spans.map((s) => s[3]?.comment ?? null)).filter(Boolean);
    }})()""")
    eq(marks, [tid], 'only the original anchor carries the id')
    # HTML from outside that tries to name a thread.
    ed.select(last, last)
    ed.js(PASTE, {'html': '<p>outsider <span data-comment="c9" data-tpw-comment="c9" style="comment:c9">text</span></p>', 'text': 'outsider text'})
    settle(ed)
    marks = ed.js("""(() => tpw.editor.blocks(0, tpw.editor.blockCount()).flatMap((b) => b.spans.map((s) => s[3]?.comment ?? null)).filter(Boolean))()""")
    eq(marks, [tid])
    assert 'outsider' in ' '.join(ed.texts())


@test
def a_comment_goes_with_text_that_is_cut_and_pasted(ed):
    ids = """() => tpw.editor.blocks(0, tpw.editor.blockCount())
      .flatMap((b) => { let at = 0; return b.spans.map((s) => [b.text.slice(at, at += s[0]), s[3]?.comment]); }).filter((x) => x[1])"""
    cut = """() => {
      window.dt = new DataTransfer();
      tpw.view.root.dispatchEvent(new ClipboardEvent('cut', { clipboardData: dt, bubbles: true, cancelable: true }));
      return dt.getData('text/html');
    }"""
    pasted = "tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))"
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'stays with its word')
    word = ed.js(ids)[0][0]
    r = ed.leaf(FIRST)
    ed.select(r['start'] + 2, r['start'] + 12)
    html = ed.js(cut)
    assert tid not in html, 'only this page knows'
    eq(ed.js(ids), [])
    settle(ed)
    eq(ed.page.locator('.tpw-comment-card').count(), 0)
    ed.caret('Type anywhere', None)
    ed.press('Enter')
    ed.js(pasted)
    settle(ed)
    eq(ed.js(ids), [[word, tid]])
    eq(ed.page.locator('.tpw-comment-card').count(), 1)
    # It has its place now, so the same text pasted again is only text.
    ed.js(pasted)
    eq(ed.js(ids), [[word, tid]])
    for _ in range(3):
        ed.press('Mod+z')
    eq(ed.js(ids), [], 'the pastes are taken back, not the cut')
    ed.press('Mod+z')
    eq(ed.js(ids), [[word, tid]])
    ed.js(pasted)
    eq(ed.js(ids), [[word, tid]], 'the cut was undone, so the comment is where it was')


@test
def a_comment_goes_with_text_cut_through_the_real_clipboard(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'stays with its word')
    r = ed.leaf(FIRST)
    ed.select(r['start'] + 2, r['start'] + 12)
    ed.press('Mod+x')
    eq(ed.js('tpw.comments.anchors.has(' + repr(tid) + ')') and ed.js(f"tpw.view.root.querySelector('[data-comment=\"{tid}\"]') !== null"), False)
    ed.press('End')
    ed.press('Mod+v')
    settle(ed)
    assert ed.js(f"tpw.view.root.querySelector('[data-comment=\"{tid}\"]') !== null")


@test
def typing_at_the_edge_of_a_comment_stays_outside_it(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'edge')
    r = ed.leaf(FIRST)
    ed.select(r['start'] + 9, r['start'] + 9)
    ed.type('Z')
    eq([s['text'] for s in spans(ed, tid) if s['on']], ['page'])
    ed.select(r['start'] + 7, r['start'] + 7)
    ed.type('Q')
    eq([s['text'] for s in spans(ed, tid) if s['on']], ['paQge'])


@test
def deleting_commented_text_hides_the_thread_and_undo_returns_it(ed):
    ed.open()
    tid = add_comment(ed, FIRST, 5, 4, 'gone soon')
    r = ed.leaf(FIRST)
    ed.select(r['start'] + 4, r['start'] + 10)
    ed.press('Backspace')
    settle(ed)
    eq(cards(ed), [], 'a thread with no text left has no card')
    ed.js('tpw.view.undo()')
    settle(ed)
    eq([c['id'] for c in cards(ed)], [tid])


@test(backends=['wasm'])
def virtualized_document_places_and_reveals_cards(ed):
    ed.open()
    ed.page.click('#big-btn')
    ed.page.wait_for_function('window.tpw.bigLoadMs', timeout=60000)
    # A comment deep in the document, then scroll back to the top.
    idx = ed.js("tpw.editor.blockCount()") // 2
    ed.js("tpw.view.setSelection(0, 0)")
    start = ed.js(f"""(() => {{
      let lo = 0, hi = tpw.editor.len();
      while (lo < hi) {{ const mid = (lo + hi) >> 1; if (tpw.editor.blockAt(mid) < {idx}) lo = mid + 1; else hi = mid; }}
      return lo;
    }})()""")
    # Make sure the target is a text leaf with room for a word.
    ed.js(f"tpw.view.setSelection({start}, {start})")
    settle(ed)
    row = ed.js(f"(() => {{ const r = tpw.view.leaves.find((x) => x.start >= {start} && x.len > 6); return {{ start: r.start, len: r.len }}; }})()")
    tid = ed.js("([a, b]) => { const t = tpw.comments.addComment('deep', a, b); return t && t.id; }", [row['start'], row['start'] + 4])
    assert tid
    ed.js("tpw.comments.setActive(null); document.getElementById('scroller').scrollTop = 0")
    settle(ed)
    # Far from the viewport the card is not built, but the thread is known.
    eq(ed.js(f"document.querySelectorAll('.tpw-comment-card[data-thread=\"{tid}\"]').length"), 0)
    eq(ed.js(f"tpw.comments.anchors.has('{tid}')"), True)
    ed.js(f"tpw.comments.focusThread('{tid}')")
    # Both read in one tick: the virtualized window re-measures after a
    # scroll, so only a simultaneous reading says the card and anchor agree.
    ed.page.wait_for_function("""(id) => {
      const s = [...document.querySelectorAll('#editor .tpw-comment-on')].find((x) => x.dataset.comment.includes(id));
      const c = document.querySelector(`.tpw-comment-card[data-thread="${id}"]`);
      if (!s || !c) return false;
      const a = s.getBoundingClientRect().top;
      return a > 0 && a < 900 && Math.abs(c.getBoundingClientRect().top - a) <= 40;
    }""", arg=tid, timeout=8000)


@test(backends=['wasm', 'mock'])
def threads_sync_between_two_editors(ed):
    page = ed.page
    open_collab(page, ed.backend)
    sec = lambda c: f'section[data-client="{c}"]'
    r = leaf(page, 'alice', 'Each ')
    place(page, 'alice', 'Each ', 0, head=4)
    page.keyboard.press(f'{MOD}+Alt+KeyM')
    page.fill(f'{sec("alice")} .tpw-cc-new', 'from alice')
    page.click(f'{sec("alice")} .tpw-cc-submit')
    wait_converged(page)
    # Side by side the editors have no margin for a panel, so Bob's card
    # opens when he clicks the commented text.
    page.click(f'{sec("bob")} .tpw-comment-on')
    page.wait_for_selector(f'{sec("bob")} .tpw-comment-card:has-text("from alice")', timeout=5000)
    for c in ('alice', 'bob'):
        eq(page.evaluate(f"document.querySelectorAll('{sec(c)} .tpw-comment-on').length"), 1, f'{c} highlights the anchor')
    tid = page.evaluate("tpwc.clients.get('alice').comments.active")
    # Bob replies; Alice sees it.
    page.fill(f'{sec("bob")} .tpw-comment-card[data-thread="{tid}"] .tpw-cc-reply-input', 'bob here')
    page.click(f'{sec("bob")} .tpw-comment-card[data-thread="{tid}"] .tpw-cc-reply-send')
    page.wait_for_selector(f'{sec("alice")} .tpw-comment-card .tpw-cc-reply:has-text("bob here")', timeout=5000)
    # Alice types above the anchor: it stays on the same words in both.
    page.evaluate("tpwc.edit('alice', tpwc.clients.get('alice').view.leaves[0].start, tpwc.clients.get('alice').view.leaves[0].start, 'New. ')")
    wait_converged(page)
    for c in ('alice', 'bob'):
        eq(page.evaluate(f"[...document.querySelectorAll('{sec(c)} .tpw-comment-on')].map((s) => s.textContent).join('')"), 'Each', c)
    # Bob resolves: the highlight leaves both editors.
    page.click(f'{sec("bob")} .tpw-comment-card[data-thread="{tid}"] .tpw-cc-resolve')
    wait_converged(page)
    page.wait_for_function(f"document.querySelectorAll('{sec('alice')} .tpw-comment-on').length === 0", timeout=5000)
    page.wait_for_function(f"document.querySelectorAll('{sec('bob')} .tpw-comment-on').length === 0", timeout=5000)


@test(backends=['wasm', 'mock'])
def offline_comment_arrives_on_reconnect_and_delete_syncs(ed):
    page = ed.page
    open_collab(page, ed.backend)
    sec = lambda c: f'section[data-client="{c}"]'
    page.evaluate("tpwc.setOffline('bob', true)")
    place(page, 'alice', 'Each ', 0, head=4)
    page.evaluate("tpwc.clients.get('alice').view.focus()")
    page.keyboard.press(f'{MOD}+Alt+KeyM')
    page.fill(f'{sec("alice")} .tpw-cc-new', 'while bob was away')
    page.click(f'{sec("alice")} .tpw-cc-submit')
    page.wait_for_timeout(500)
    eq(page.evaluate(f"document.querySelectorAll('{sec('bob')} .tpw-comment-on').length"), 0)
    page.evaluate("tpwc.setOffline('bob', false)")
    wait_converged(page)
    page.click(f'{sec("bob")} .tpw-comment-on')
    page.wait_for_selector(f'{sec("bob")} .tpw-comment-card:has-text("while bob was away")', timeout=5000)
    # Bob deletes it: one undo step for Bob, and Alice loses the card and highlight.
    tid = page.evaluate("tpwc.clients.get('alice').comments.active")
    page.click(f'{sec("bob")} .tpw-comment-card[data-thread="{tid}"] .tpw-cc-delete')
    wait_converged(page)
    page.wait_for_function(f"document.querySelectorAll('{sec('alice')} .tpw-comment-card').length === 0", timeout=5000)
    eq(page.evaluate(f"document.querySelectorAll('{sec('alice')} .tpw-comment-on').length"), 0)



THREADS = """(who) => {
  const { comments, view } = tpwc.clients.get(who);
  comments.refresh();
  return [...comments.anchors.values()].map((a) => [comments.store.get(a.id)?.text, a.quote]).sort();
}"""


def says(page, who, prefix, word, text):
    r = leaf(page, who, prefix)
    at = page.evaluate("(a) => tpwc.clients.get(a.who).view.leaves.find((r) => r.text.includes(a.prefix)).text.indexOf(a.word)", {'who': who, 'prefix': prefix, 'word': word})
    page.evaluate("(a) => void tpwc.clients.get(a.who).comments.addComment(a.text, a.from, a.to)", {'who': who, 'text': text, 'from': r['start'] + at, 'to': r['start'] + at + len(word)})


@test
def two_comments_made_on_the_same_words_at_once_both_stay(ed):
    page = ed.page
    for away in ('alice', 'bob'):
        open_collab(page, ed.backend)
        word = page.evaluate("tpwc.clients.get('alice').view.leaves.find((r) => r.text.includes('Each ')).text.split(' ').slice(0, 3)")
        page.evaluate(f"tpwc.setOffline('{away}', true)")
        says(page, 'alice', 'Each ', ' '.join(word[:2]), 'from Alice')
        says(page, 'bob', 'Each ', ' '.join(word[1:]), 'from Bob')
        page.evaluate(f"tpwc.setOffline('{away}', false)")
        want = [['from Alice', ' '.join(word[:2])], ['from Bob', ' '.join(word[1:])]]
        for who in ('alice', 'bob'):
            try:
                page.wait_for_function(f"JSON.stringify(({THREADS})('{who}')) === {json.dumps(json.dumps(want, separators=(',', ':')))}", timeout=4000)
            except Exception:
                eq(page.evaluate(THREADS, who), want, f'{who}, with {away} away')
        wait_converged(page)
        # One that is deleted after all goes, and the other one stays.
        page.evaluate("(() => { const { comments } = tpwc.clients.get('bob'); comments.remove([...comments.anchors.keys()].find((id) => comments.store.get(id).text === 'from Bob')); })()")
        page.wait_for_function(f"({THREADS})('alice').length === 1", timeout=4000)
        wait_converged(page)
        page.wait_for_timeout(200)
        for who in ('alice', 'bob'):
            eq(page.evaluate(THREADS, who), want[:1], who)



@test
def undoing_ones_own_comment_leaves_the_one_a_peer_made_there(ed):
    page = ed.page
    open_collab(page, ed.backend)

    def both(want, why):
        for who in ('alice', 'bob'):
            try:
                page.wait_for_function(f"({THREADS})('{who}').map((t) => t[0]).join() === '{want}'", timeout=3000)
            except Exception:
                eq(','.join(t for t, _ in page.evaluate(THREADS, who)), want, f'{who}, {why}')
        wait_converged(page)

    says(page, 'alice', 'Each ', 'Each', 'one')
    both('one', 'made')
    says(page, 'bob', 'Each ', 'Each', 'two')
    both('one,two', 'both made')
    for _ in range(2):
        page.evaluate("void tpwc.clients.get('alice').view.undo()")
        both('two', 'after the undo')
        page.evaluate("void tpwc.clients.get('alice').view.redo()")
        both('one,two', 'after the redo')
    # One deleted here is deleted again by a redo.
    page.evaluate("(() => { const { comments } = tpwc.clients.get('alice'); comments.remove([...comments.anchors.keys()].find((id) => comments.store.get(id).text === 'two')); })()")
    both('one', 'deleted')
    page.evaluate("void tpwc.clients.get('alice').view.undo()")
    both('one,two', 'the delete undone')
    page.evaluate("void tpwc.clients.get('alice').view.redo()")
    both('one', 'the delete redone')


FULL = 'These words have 8 comments, as many as they can.'


@test
def a_ninth_comment_on_the_same_words_says_there_is_no_room_and_loses_none(ed):
    ed.open()
    for n in range(8):
        add_comment(ed, FIRST, 5, 4, f'number {n + 1}')
    eq(ed.js('tpw.comments.anchors.size'), 8)
    r = ed.leaf(FIRST)
    ed.select(r['start'] + 5, r['start'] + 9)
    ed.kb.press(f'{MOD}+Alt+KeyM')
    note = ed.page.locator('.tpw-cc-note')
    assert FULL in note.inner_text(), 'said before anything is written'
    ed.page.fill('.tpw-cc-new', 'number 9')
    ed.page.click('.tpw-cc-submit')
    settle(ed)
    eq(ed.js('tpw.comments.anchors.size'), 8)
    eq(ed.js('tpw.comments.store.list().length'), 8)
    eq(ed.page.input_value('.tpw-cc-new'), 'number 9')
    # Other words take it, with what was written.
    ed.select(r['start'], r['start'] + 4)
    ed.kb.press(f'{MOD}+Alt+KeyM')
    eq(note.inner_text(), '')
    eq(ed.page.input_value('.tpw-cc-new'), 'number 9')
    ed.page.click('.tpw-cc-submit')
    settle(ed)
    eq(ed.js('tpw.comments.anchors.size'), 9)


@test
def a_comment_a_peer_left_no_room_for_goes_back_to_who_wrote_it(ed):
    page = ed.page
    open_collab(page, ed.backend)
    for n in range(7):
        says(page, 'alice', 'Each ', 'Each', f'number {n + 1}')
    wait_converged(page)
    for who in ('alice', 'bob'):
        page.wait_for_function(f"({THREADS})('{who}').length === 7", timeout=4000)
    page.evaluate("tpwc.setOffline('bob', true)")
    says(page, 'alice', 'Each ', 'Each', 'from Alice')
    says(page, 'bob', 'Each ', 'Each', 'from Bob')
    page.evaluate("tpwc.setOffline('bob', false)")
    wait_converged(page)
    page.wait_for_function("['alice', 'bob'].some((who) => tpwc.clients.get(who).comments.pending)", timeout=4000)
    got = page.evaluate("""['alice', 'bob'].map((who) => {
      const { comments } = tpwc.clients.get(who);
      return [who, comments.composerText.value, comments.composerNote.textContent];
    }).filter((x) => x[1])""")
    eq(len(got), 1, 'one of them')
    assert got[0][1] == f'from {got[0][0].title()}' and FULL in got[0][2], got
    page.wait_for_timeout(300)
    for who in ('alice', 'bob'):
        threads = [t for t, _ in page.evaluate(THREADS, who)]
        eq(len(threads), 8, who)
        assert got[0][1] not in threads, threads


ATOMS = """() => {
  const dot = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  tpw.editor.load(`Above the picture\\n![A red dot](${dot} =80)\\nBetween them\\n$$x^2 + 1$$\\nBelow`, 0);
  tpw.view.refresh();
  tpw.view.focus();
}"""


@test
def a_selected_picture_and_a_formula_take_a_comment(ed):
    ed.open()
    ed.js(ATOMS)
    settle(ed)
    for kind, body, quote in (('image', 'too dark', 'A red dot'), ('math', 'why one?', 'x^2 + 1')):
        atom = ed.page.locator(f'#editor [data-tpw-atom="{kind}"]')
        atom.click()
        settle(ed)
        assert ed.js('!document.getElementById("comment-btn").disabled'), kind
        ed.kb.press(f'{MOD}+Alt+KeyM')
        ed.page.wait_for_selector('.tpw-cc-new', state='visible')
        ed.page.keyboard.type(body)
        ed.page.click('.tpw-cc-submit')
        settle(ed)
        card = ed.page.locator(f'.tpw-comment-card:has-text("{body}")')
        eq(card.locator('.tpw-cc-quote').inner_text(), quote)
        assert 'tpw-comment-on' in atom.get_attribute('class'), kind
        box, at = atom.bounding_box(), card.bounding_box()
        assert abs(box['y'] - at['y']) <= 6, (kind, box, at)
    # The highlight takes no room, or the picture would jump.
    eq(ed.js("(() => { const i = document.querySelector('#editor .tpw-image'); return [i.offsetWidth, i.offsetHeight]; })()"), [80, 80])
    # A click on either finds the other.
    ed.page.locator('#editor [data-tpw-atom="image"]').click()
    settle(ed)
    eq([c['active'] for c in cards(ed) if 'too dark' in c['text']], [True])
    ed.page.locator('.tpw-comment-card:has-text("why one?") .tpw-cc-body').click()
    settle(ed)
    eq(ed.js("document.querySelector('#editor .tpw-atom-selected')?.dataset.tpwAtom"), 'math')
    # Cut and pasted elsewhere, it is still there; copied, it is not.
    ed.press('Mod+x')
    settle(ed)
    eq(len(cards(ed)), 1)
    ed.caret('Below', None)
    ed.press('Mod+v')
    settle(ed)
    eq(sorted(c['text'].count('why one?') for c in cards(ed)), [0, 1])
    eq(ed.js("tpw.comments.anchors.size"), 2)
    ed.press('Mod+z')
    ed.press('Mod+z')
    settle(ed)
    eq(ed.js("[...tpw.comments.anchors.values()].map((a) => a.quote)"), ['A red dot', 'x^2 + 1'])


@test
def two_people_comment_on_one_picture(ed):
    page = ed.page
    open_collab(page, ed.backend)
    page.evaluate("""() => {
      const { view } = tpwc.clients.get('alice');
      const last = view.leaves.at(-1);
      view.setSelection(last.start + last.len);
      const dt = new DataTransfer();
      dt.setData('text/html', '<p>before</p><p><img src="https://example.com/none.png" alt="Both see it" width="90"></p><p>after</p>');
      view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    wait_converged(page)
    pic = "tpwc.clients.get('{0}').view.leaves.find((r) => r.atom?.type === 'image')"
    for away in ('alice', 'bob'):
        page.evaluate(f"tpwc.setOffline('{away}', true)")
        for who in ('alice', 'bob'):
            page.evaluate(f"(() => {{ const r = {pic.format(who)}; tpwc.clients.get('{who}').comments.addComment('{who} without {away}', r.start, r.start + r.len); }})()")
        page.evaluate(f"tpwc.setOffline('{away}', false)")
        wait_converged(page)
    want = sorted([f'{who} without {away}', 'Both see it'] for who in ('alice', 'bob') for away in ('alice', 'bob'))
    for who in ('alice', 'bob'):
        try:
            page.wait_for_function(f"({THREADS})('{who}').length === 4", timeout=4000)
        except Exception:
            pass
        eq(page.evaluate(THREADS, who), want, who)
        eq(page.evaluate(f"tpwc.clients.get('{who}').view.root.querySelectorAll('.tpw-image.tpw-comment-on, .tpw-image-missing.tpw-comment-on').length"), 1)


if __name__ == '__main__':
    run()
