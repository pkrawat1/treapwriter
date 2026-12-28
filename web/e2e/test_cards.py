"""The margin column that comment and suggestion cards share, as a person who
writes and reviews at the same time sees it: the order of the cards, which
one is in use, and what the keyboard reaches after a button on one."""
from harness import test, eq, run
from test_collab import open_collab, place, leaf, wait_converged
from test_suggest import fresh

TEXT = 'The report shows that revenue grew in every region while costs stayed flat and the office in Berlin opened ahead of plan.'
CARDS = """[...document.querySelectorAll('.tpw-sug-card, .tpw-comment-card')]
  .map((c) => [c.getBoundingClientRect().top, (c.querySelector('.tpw-sug-what') ?? c.querySelector('.tpw-cc-body')).textContent, c.classList.contains('tpw-active')])
  .sort((a, b) => a[0] - b[0])"""


def pick(ed, prefix, word):
    r = ed.leaf(prefix)
    at = r['text'].index(word)
    ed.select(r['start'] + at, r['start'] + at + len(word))


def comment(ed, prefix, word, text):
    pick(ed, prefix, word)
    ed.page.click('#comment-btn')
    ed.type(text)
    ed.press('Mod+Enter')


def settle(ed):
    ed.js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))')


def click_text(ed, prefix):
    """Clicks the middle of the first line of the leaf that starts so."""
    box = ed.js("""(p) => {
      const el = [...document.querySelectorAll('#editor p')].find((e) => e.textContent.startsWith(p));
      const r = el.getBoundingClientRect();
      return [r.left + 20, r.top + 12];
    }""", prefix)
    ed.page.mouse.click(*box)
    settle(ed)


def active(ed):
    settle(ed)
    return [text for _, text, on in ed.js(CARDS) if on]


@test
def cards_of_one_line_stand_in_the_order_of_its_text(ed):
    fresh(ed, 'Title', 'One flat fee in Berlin, ahead of plan.', 'End')
    comment(ed, 'One', 'ahead', 'Really?')
    pick(ed, 'One', 'flat')
    ed.press('Backspace')
    pick(ed, 'One', 'Berlin')
    ed.press('Mod+b')
    click_text(ed, 'End')
    eq([text for _, text, _ in ed.js(CARDS)], ['Delete \u201cflat\u201d', 'Format: bold', 'Really?'])


@test
def the_card_in_use_is_the_one_the_caret_is_in(ed):
    fresh(ed, 'Title', TEXT, 'Another paragraph', 'End')
    pick(ed, 'The', 'revenue')
    ed.press('Mod+b')
    eq(active(ed), ['Format: bold'], 'a new suggestion is in use')
    pick(ed, 'The', 'flat')
    ed.press('Backspace')
    eq(active(ed), ['Delete \u201cflat\u201d'])
    comment(ed, 'The', 'Berlin', 'Which one?')
    eq(active(ed), ['Which one?'])
    click_text(ed, 'End')
    eq(active(ed), [], 'the caret left the comment')
    ed.page.click('.tpw-sug-card:has-text("bold") .tpw-sug-what')
    eq(active(ed), ['Format: bold'])
    ed.page.click('.tpw-comment-card .tpw-cc-body')
    eq(active(ed), ['Which one?'], 'one card of the column at a time')
    click_text(ed, 'Another')
    eq(active(ed), [])
    ed.page.click('.tpw-sug-card:has-text("bold") .tpw-sug-what')
    click_text(ed, 'End')
    eq(active(ed), [])
    ed.type('x')
    eq(active(ed), ['Add \u201cx\u201d'], 'so is one being typed')


@test
def a_click_on_a_comment_card_selects_its_text(ed):
    fresh(ed, 'Title', TEXT, 'Another paragraph', *['More'] * 60, 'End')
    comment(ed, 'The', 'Berlin', 'Which one?')
    pick(ed, 'The', 'office in Berlin')
    ed.press('Mod+b')
    r = ed.leaf('The')
    at = r['start'] + r['text'].index('Berlin')
    ed.caret('End')
    settle(ed)
    ed.js('tpw.view.scroller.scrollTop = 0')
    settle(ed)
    ed.page.click('.tpw-comment-card .tpw-cc-body')
    eq(active(ed), ['Which one?'], 'and not the suggestion that is there too')
    eq(ed.sel(), {'anchor': at, 'head': at + 6})
    eq(ed.js('getSelection().toString()'), 'Berlin')
    assert ed.js('tpw.view.hasFocus()'), 'as after a click on a suggestion'
    ed.page.click('.tpw-sug-card .tpw-sug-what')
    eq(active(ed), ['Format: bold'], 'nor the comment')
    # Someone who goes to answer keeps the place they are writing at.
    ed.caret('Title')
    ed.page.click('.tpw-comment-card .tpw-cc-reply-input')
    eq(active(ed), ['Which one?'])
    ed.type('That one')
    eq(ed.js("document.querySelector('.tpw-cc-reply-input').value"), 'That one')
    eq(ed.sel()['anchor'], ed.leaf('Title')['start'])


@test
def a_long_name_leaves_the_buttons_of_a_card_where_they_are(ed):
    fresh(ed, 'Title', TEXT, 'End')
    boxes = """() => [...document.querySelectorAll('.tpw-comment-card, .tpw-sug-card')].map((card) => {
      const box = (s) => card.querySelector(s)?.getBoundingClientRect();
      const [c, by, act] = [card.getBoundingClientRect(), box('.tpw-cc-author, .tpw-sug-author'), box('.tpw-cc-actions')];
      return { by: by.right <= (act?.left ?? c.right), top: !act || Math.abs(act.top - by.top) < 6, wide: card.scrollWidth > card.clientWidth };
    })"""
    for name in ['Alice', 'Dr. Maximiliana Konstantinopoulou-Featherstonehaugh', 'Donaudampfschifffahrtsgesellschaftskapitaen']:
        ed.js("""(name) => {
          tpw.comments.user = { id: name, name };
          tpw.suggestions.authors = { name: () => name };
        }""", name)
        comment(ed, 'The', 'Berlin', name)
        ed.js("(name) => tpw.comments.reply([...tpw.comments.store.threads.keys()].at(-1), name)", name)
        pick(ed, 'The', 'flat')
        ed.press('Backspace')
        settle(ed)
        for box in ed.js(boxes):
            eq(box, {'by': True, 'top': True, 'wide': False}, name)


@test
def comments_and_suggestions_give_a_person_one_name(ed):
    fresh(ed, 'Title', TEXT, 'End')
    comment(ed, 'The', 'Berlin', 'Which one?')
    pick(ed, 'The', 'flat')
    ed.press('Backspace')
    settle(ed)
    eq(ed.js("[...document.querySelectorAll('.tpw-cc-author, .tpw-sug-author')].map((e) => e.textContent)"), ['Alice', 'Alice'])


@test
def undo_works_right_after_a_button_on_a_comment(ed):
    fresh(ed, 'Title', TEXT, 'End', mode='edit')
    comment(ed, 'The', 'Berlin', 'Which one?')
    ed.page.click('.tpw-comment-card .tpw-cc-delete')
    settle(ed)
    eq(ed.js(CARDS), [])
    ed.press('Mod+z')
    settle(ed)
    eq([text for _, text, _ in ed.js(CARDS)], ['Which one?'])
    ed.page.click('.tpw-comment-card .tpw-cc-resolve')
    settle(ed)
    eq(ed.js(CARDS), [])
    assert ed.js('tpw.view.hasFocus()'), 'the text has the keyboard again'


@test
def cards_over_a_narrow_page_do_not_cover_each_other_and_stay_on_screen(ed):
    fresh(ed, 'Title', *[f'Line {i} with a budget word' for i in range(14)], *['More'] * 30)
    ed.page.set_viewport_size({'width': 390, 'height': 700})
    boxes = """[...document.querySelectorAll('.tpw-sug-card, .tpw-comment-card')].map((c) => {
      const r = c.getBoundingClientRect(), s = tpw.view.scroller.getBoundingClientRect();
      return [r.top, r.bottom, r.top >= s.top && r.bottom <= s.bottom];
    }).sort((a, b) => a[0] - b[0])"""
    pick(ed, 'Line 3', 'budget')
    ed.press('Backspace')
    pick(ed, 'Line 3', 'budget')
    ed.js('tpw.comments.beginComment()')
    ed.type('Really?')
    ed.press('Mod+Enter')
    ed.caret('Title')
    settle(ed)
    eq(ed.js(boxes), [])
    ed.caret('Line 3', 16)
    settle(ed)
    got = ed.js(boxes)
    eq(len(got), 2, 'its comment and its suggestion')
    assert got[0][1] <= got[1][0], f'one below the other: {got}'
    pick(ed, 'Line 12', 'budget')
    ed.press('Backspace')
    ed.caret('Title')
    ed.js("""(() => {
      const mark = [...document.querySelectorAll('#editor del')].at(-1).getBoundingClientRect();
      const { scroller } = tpw.view;
      scroller.scrollTop += mark.bottom - scroller.getBoundingClientRect().bottom + 70;
    })()""")
    settle(ed)
    x, y = ed.js("(() => { const r = [...document.querySelectorAll('#editor del')].at(-1).getBoundingClientRect(); return [r.left + 9, r.top + 9]; })()")
    ed.page.mouse.click(x, y)
    settle(ed)
    got = ed.js(boxes)
    eq([on for _, _, on in got], [True], 'whole on screen, above its text when there is no room below')


@test
def cards_of_a_paper_full_of_suggestions_come_by_with_their_text(ed):
    """Three to a paragraph take more room than the paragraph does."""
    fresh(ed, *[TEXT] * 60, mode='edit')
    ed.js("""() => {
      const { editor, view } = tpw;
      view.applyUntracked(() => {
        const rows = view.index.leavesIn(0, editor.len());
        rows.forEach((r, i) => ['shows', 'grew', 'Berlin'].forEach((word, k) => {
          const at = r.start + r.text.indexOf(word);
          editor.setMarkAttr(at, at + word.length, 'del', `s${i}x${k}:1:${(1e12).toString(36)}`, 0, 0);
        }));
      });
    }""")
    settle(ed)
    eq(ed.js('tpw.suggestions.count()'), 180)
    measure = """(at) => new Promise((done) => {
      const { scroller } = tpw.view;
      scroller.scrollTop = at * (document.querySelector('.tpw-page').offsetHeight - scroller.clientHeight);
      let n = 6;
      const next = () => (--n ? requestAnimationFrame(next) : done((() => {
        const s = scroller.getBoundingClientRect();
        const on = (el) => { const r = el.getBoundingClientRect(); return r.bottom > s.top && r.top < s.bottom; };
        const texts = new Set([...document.querySelectorAll('#editor [data-sug]')].filter(on).map((e) => e.dataset.sug));
        const cards = [...document.querySelectorAll('.tpw-sug-card')].filter(on).map((c) => c.dataset.sug);
        return [cards.length, cards.filter((id) => texts.has(id)).length];
      })()));
      requestAnimationFrame(next);
    })"""
    for at in (0, 0.2, 0.5, 0.8, 1):
        shown, beside = ed.js(measure, at)
        assert shown >= 7, shown
        assert beside >= shown / 2, f'{beside} of {shown} cards are of the text on screen, {at} of the way down'


@test
def the_keyboard_alone_reaches_and_answers_a_card(ed):
    fresh(ed, 'Title', 'One flat fee in Berlin, ahead of plan.', 'End')
    # Made in the other order than they have in the text.
    comment(ed, 'One', 'ahead', 'Really?')
    pick(ed, 'One', 'Berlin')
    ed.press('Mod+b')
    pick(ed, 'One', 'flat')
    ed.press('Backspace')
    focus = "[document.activeElement.textContent, document.activeElement.closest('[role=group]')?.getAttribute('aria-label')]"
    ed.caret('End')
    ed.press('Alt+F12')
    assert ed.js('tpw.view.hasFocus()'), 'no card at the caret'
    ed.caret('One', 5)
    ed.press('Alt+F12')
    first = ['Accept', 'Suggestion by Alice: Delete \u201cflat\u201d']
    eq(ed.js(focus), first)
    ed.press('Tab')
    eq(ed.js(focus), ['Reject', first[1]])
    ed.press('Tab')
    eq(ed.js(focus), ['Accept', 'Suggestion by Alice: Format: bold'], 'the next one in the text')
    ed.press('Escape')
    assert ed.js('tpw.view.hasFocus()')
    ed.press('Alt+F12')
    ed.press('Enter')
    assert ed.js('tpw.view.hasFocus()')
    eq(ed.texts()[1], 'One  fee in Berlin, ahead of plan.')
    ed.press('Mod+z')
    eq(ed.texts()[1], 'One flat fee in Berlin, ahead of plan.')
    ed.caret('One', 28)
    ed.press('Alt+F12')
    ed.type('Yes')
    eq(ed.js("[document.activeElement.className, document.activeElement.value]"), ['tpw-cc-reply-input', 'Yes'])
    eq(ed.js(focus)[1], 'Comment by Alice: Really?')
    ed.press('Mod+Enter')
    settle(ed)
    eq(ed.js("[...document.querySelectorAll('.tpw-cc-reply .tpw-cc-body')].map((e) => e.textContent)"), ['Yes'])
    eq(ed.js("document.activeElement.className"), 'tpw-cc-reply-input', 'ready for more')
    ed.press('Escape')
    assert ed.js('tpw.view.hasFocus()')


@test
def a_reply_is_written_on_while_a_peer_answers_and_edits_the_text(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0')
    r = leaf(p, 'bob', 'Each ')
    at = r['text'].index('hub')
    place(p, 'bob', 'Each ', at, at + 3)
    p.click('[data-client=bob] .tpw-comment-btn')
    ed.type('What is a hub?')
    ed.press('Mod+Enter')
    p.click('[data-client=bob] .tpw-cc-reply-input')
    ed.type('An answr')
    ed.press('ArrowLeft')
    p.evaluate("() => { window.field = document.activeElement; }")
    p.wait_for_function("tpwc.clients.get('alice').comments.anchors.size === 1")
    p.evaluate("""(at) => {
      const { comments, view } = tpwc.clients.get('alice');
      comments.reply([...comments.anchors.keys()][0], 'The server');
      // A command would take the page's one focus to her editor.
      view.applyUntracked((editor) => editor.applyEdit(at + 1, at + 1, 'uuu', 1, 0, 0));
    }""", r['start'] + at)
    p.wait_for_selector('[data-client=bob] .tpw-cc-reply:has-text("The server")')
    p.wait_for_function("document.querySelector('[data-client=bob] .tpw-cc-quote')?.textContent === 'huuuub'")
    ed.type('e')
    eq(p.evaluate('[document.activeElement === field, field.isConnected, field.value]'), [True, True, 'An answer'])


@test
def a_comment_half_written_waits_while_its_writer_edits_the_text(ed):
    fresh(ed, 'Title', TEXT, 'End', mode='edit')
    pick(ed, 'The', 'Berlin')
    ed.page.click('#comment-btn')
    ed.type('Which one? There are two offices there, and only one of them has opened as far as I know.')
    settle(ed)
    field = "[document.querySelector('.tpw-cc-new')].map((f) => [f.value.length, f.scrollHeight <= f.clientHeight])[0]"
    eq(ed.js(field), [89, True], 'all of it shows')
    ed.press('Escape')
    assert ed.js('tpw.view.hasFocus()')
    ed.caret('The', 4)
    ed.type('new ')
    settle(ed)
    eq(ed.js(field), [89, True])
    ed.page.click('.tpw-cc-submit')
    settle(ed)
    eq(ed.js("[document.querySelector('.tpw-comment-on').textContent, document.querySelector('.tpw-cc-quote').textContent]"), ['Berlin', 'Berlin'])
    # One nobody has written anything in goes, as does one whose words went.
    composer = "document.querySelector('.tpw-comment-composer') !== null"
    pick(ed, 'The', 'costs')
    ed.page.click('#comment-btn')
    settle(ed)
    assert ed.js(composer)
    ed.press('Escape')
    settle(ed)
    assert not ed.js(composer)
    pick(ed, 'The', 'costs')
    ed.page.click('#comment-btn')
    ed.type('Hm')
    pick(ed, 'The', 'costs')
    ed.press('Backspace')
    settle(ed)
    assert not ed.js(composer)
    # A reply shows all of its lines too.
    ed.page.click('.tpw-cc-reply-input')
    ed.type('One line of a reply and then another one, which is longer than the field is wide.')
    settle(ed)
    eq(ed.js("[document.activeElement.scrollHeight <= document.activeElement.clientHeight, document.activeElement.clientHeight > 40]"), [True, True])


@test
def text_that_stays_when_paragraphs_are_merged_does_not_look_struck(ed):
    fresh(ed, 'Title', TEXT, 'Middle one', 'Last of the three', 'End')
    start = ed.leaf('The')['start'] + 4
    ed.select(start, ed.leaf('Last')['start'] + 4)
    ed.press('Backspace')
    eq(active(ed), ['Delete \u201creport shows that revenue grew in every region while costs stayed flat and the\u2026\u201d'])
    look = """(p) => {
      const el = [...document.querySelectorAll('#editor p')].find((e) => e.textContent.startsWith(p));
      const clear = (e, part) => getComputedStyle(e, part).backgroundColor === 'rgba(0, 0, 0, 0)';
      return [el.classList.contains('tpw-sug-active'), clear(el), clear(el, '::before'), clear(el.querySelector('del'))];
    }"""
    eq(ed.js(look, 'Last'), [True, True, False, False], 'only the mark and what goes are tinted')
    ed.press('Mod+z')
    at = ed.leaf('Middle')['start']
    ed.select(at + 7, ed.leaf('Last')['start'] + 4)
    ed.press('Backspace')
    eq(active(ed), ['Delete \u201cone Last\u201d'], 'words of two paragraphs do not run together')


@test
def the_button_for_resolved_comments_is_whole_and_clear_of_the_cards(ed):
    for path in ('dom', 'collab'):
        if path == 'dom':
            fresh(ed, 'One flat fee in Berlin', *['Text'] * 60, mode='edit')
        else:
            open_collab(ed.page, ed.backend, 'clients=1')
            ed.js("""() => {
              const { view, comments } = tpwc.clients.get('alice');
              window.tpw = { view, comments, editor: view.editor };
              view.focus();
            }""")
        first = ed.js('tpw.view.leaves[0].text.slice(0, 5)')
        r = ed.leaf(first)
        for i in range(5):
            ed.js('(a) => tpw.comments.addComment(a.text, a.from, a.from + 2)', {'text': f'Number {i}', 'from': r['start'] + 3 * i})
        settle(ed)
        ed.page.click('.tpw-comment-card:has-text("Number 0") .tpw-cc-resolve')
        ed.js('tpw.comments.focusThread([...tpw.comments.anchors.keys()].at(-1))')
        settle(ed)
        box = "(s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.top, r.bottom]; }"
        top, bottom = ed.js(box, '.tpw-cc-toggle')
        assert top >= ed.js(box, '.tpw-scroller')[0], 'not under the toolbar'
        assert ed.js(CARDS)[0][0] >= bottom, 'no card over it'


@test
def a_card_over_a_narrow_page_goes_when_the_caret_does(ed):
    """And a peer's typing neither opens one nor closes the one in use."""
    p = open_collab(ed.page, ed.backend, 'latency=0')
    r = leaf(p, 'bob', 'Each ')
    at = r['text'].index('hub')
    shown = "[...document.querySelectorAll('[data-client=bob] .tpw-comment-card, [data-client=bob] .tpw-sug-card')].map((c) => (c.querySelector('.tpw-sug-what') ?? c.querySelector('.tpw-cc-body')).textContent)"
    place(p, 'bob', 'Each ', at, at + 3)
    p.click('[data-client=bob] .tpw-comment-btn')
    ed.type('What is a hub?')
    ed.press('Mod+Enter')
    settle(ed)
    eq(p.evaluate(shown), ['What is a hub?'])
    p.evaluate("""() => { const v = tpwc.clients.get('alice').view; v.command((ctx) => { ctx.editor.applyEdit(0, 0, 'New: ', 1, 0, 0); return { anchor: 0, head: 0 }; }, 'edit'); }""")
    wait_converged(p)
    settle(ed)
    eq(p.evaluate(shown), ['What is a hub?'])
    place(p, 'bob', 'Move the', 3)
    settle(ed)
    eq(p.evaluate(shown), [], 'the card is off the text')
    p.evaluate("() => { const v = tpwc.clients.get('bob').view; v.setMode('suggest'); }")
    ed.type('typed')
    settle(ed)
    eq(p.evaluate(shown), [], 'nothing over what is being typed')
    p.evaluate("""() => { const v = tpwc.clients.get('alice').view; v.command((ctx) => { ctx.editor.applyEdit(0, 0, 'More: ', 1, 0, 0); return { anchor: 0, head: 0 }; }, 'edit'); }""")
    wait_converged(p)
    settle(ed)
    eq(p.evaluate(shown), [], 'nor when a peer types')



REPLY = "document.querySelector('.tpw-cc-reply-input')?.value"


def thread(ed, value):
    """A peer resolves the one thread there is, or opens it again."""
    ed.js(f"void tpw.comments.store.apply({{ op: 'resolve', id: [...tpw.comments.anchors.keys()][0], value: {value} }})")
    settle(ed)


@test
def a_reply_half_written_is_there_when_its_card_comes_back(ed):
    fresh(ed, 'Title', TEXT, *[f'Paragraph {n}' for n in range(150)], 'End', mode='edit')
    comment(ed, 'The', 'Berlin', 'Which one?')
    ed.page.click('.tpw-cc-reply-input')
    ed.type('The one in the north, I think, which has the two floors and the garden behind it.')
    settle(ed)
    tall = ed.js("document.activeElement.clientHeight")
    ed.press('Escape')
    ed.caret('The', 0)
    ed.js('void (tpw.view.scroller.scrollTop = 1e6)')
    settle(ed)
    settle(ed)
    eq(ed.js("document.querySelectorAll('.tpw-comment-card').length"), 0)
    ed.js('void (tpw.view.scroller.scrollTop = 0)')
    settle(ed)
    settle(ed)
    eq(ed.js(REPLY), 'The one in the north, I think, which has the two floors and the garden behind it.')
    eq(ed.js("document.querySelector('.tpw-cc-reply-input').clientHeight"), tall, 'all of it shows')
    ed.page.click('.tpw-cc-reply-send')
    settle(ed)
    eq(ed.js(REPLY), '')
    thread(ed, 'true')
    thread(ed, 'false')
    eq(ed.js(REPLY), '', 'what was sent does not come back')


@test
def a_card_stays_while_a_reply_is_written_in_it_and_a_peer_resolves_the_comment(ed):
    fresh(ed, 'Title', TEXT, 'End', mode='edit')
    comment(ed, 'The', 'Berlin', 'Which one?')
    ed.page.click('.tpw-cc-reply-input')
    ed.type('Not so ')
    thread(ed, 'true')
    ed.type('fast')
    eq(ed.js(REPLY), 'Not so fast')
    ed.press('Mod+Enter')
    ed.press('Escape')
    settle(ed)
    # An answer nobody can see is no answer.
    eq(ed.js("[...document.querySelectorAll('.tpw-cc-reply .tpw-cc-body')].map((e) => e.textContent)"), ['Not so fast'])
    # Without one the card goes once its writer has left it, and the words wait.
    ed.page.click('.tpw-cc-reply-input')
    ed.type('And')
    thread(ed, 'true')
    ed.press('Escape')
    settle(ed)
    eq(ed.js("document.querySelectorAll('.tpw-comment-card').length"), 0)
    thread(ed, 'false')
    eq(ed.js(REPLY), 'And')


@test
def a_comment_is_kept_when_a_peer_takes_its_words_away_while_it_is_written(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0')
    bob = '[data-client=bob]'
    r = leaf(p, 'bob', 'Each ')
    at = r['text'].index('hub')
    place(p, 'bob', 'Each ', at, at + 3)
    p.click(f'{bob} .tpw-comment-btn')
    ed.type('What is a hub?')
    p.evaluate("(a) => tpwc.clients.get('alice').view.applyUntracked((e) => e.applyEdit(a - 1, a + 4, '', 1, 0, 0))", r['start'] + at)
    p.wait_for_function("(() => { const { pending } = tpwc.clients.get('bob').comments; return pending.from === pending.to; })()")
    ed.press('Mod+Enter')
    field = f"document.querySelector('{bob} .tpw-cc-new')?.value"
    note = f"document.querySelector('{bob} .tpw-comment-composer [role=alert]')?.textContent"
    eq(p.evaluate(field), 'What is a hub?')
    assert 'gone' in (p.evaluate(note) or ''), 'it says why'
    # It goes on whatever its writer picks next.
    ed.press('Escape')
    place(p, 'bob', 'Each ', 4, 4)
    ed.type(' new')
    place(p, 'bob', 'Each ', 0, 4)
    p.click(f'{bob} .tpw-comment-btn')
    eq([p.evaluate(field), p.evaluate(note)], ['What is a hub?', ''])
    ed.press('Mod+Enter')
    p.wait_for_selector(f'{bob} .tpw-comment-card:not(.tpw-comment-composer)')
    eq(p.evaluate(f"[...document.querySelectorAll('{bob} .tpw-comment-card')].map((c) => [c.querySelector('.tpw-cc-quote').textContent, c.querySelector('.tpw-cc-body').textContent])"), [['Each', 'What is a hub?']])


@test
def a_comment_half_written_outlasts_a_lock(ed):
    fresh(ed, 'Title', TEXT, 'End', mode='edit')
    pick(ed, 'The', 'Berlin')
    ed.page.click('#comment-btn')
    ed.type('Which one?')
    ed.js('void tpw.view.setReadOnly(true)')
    settle(ed)
    ed.js('void tpw.view.setReadOnly(false)')
    pick(ed, 'The', 'Berlin')
    ed.page.click('#comment-btn')
    eq(ed.js("document.querySelector('.tpw-cc-new').value"), 'Which one?')


@test
def the_comment_button_is_off_where_there_is_nothing_to_comment_on(ed):
    fresh(ed, 'Title', '![cat](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==)', '', '', 'End', mode='edit')
    pick(ed, 'End', 'End')
    eq(ed.js("document.querySelector('#comment-btn').disabled"), False)
    ed.js("(() => { const r = tpw.view.leaves[1]; tpw.view.setSelection(r.start, r.start + r.len); })()")
    settle(ed)
    eq(ed.js("document.querySelector('#comment-btn').disabled"), False)
    ed.js("tpw.view.setSelection(tpw.view.leaves[2].start, tpw.view.leaves[3].start)")
    settle(ed)
    eq(ed.js("[tpw.view.leaves[2].len, tpw.view.leaves[3].len]"), [0, 0])
    eq(ed.js("[document.querySelector('#comment-btn').disabled, tpw.comments.beginComment()]"), [True, False])


# --- a panel over the text of a narrow window

PANELS = {'outline': '.tpw-outline', 'versions': '.tpw-versions'}
# What of the panels and the cards shows, and whether a card lies on a panel.
OVER = """(root) => {
  root ??= document;
  const seen = (s) => [...root.querySelectorAll(s)].filter((e) => e.getClientRects().length);
  const cards = seen('.tpw-sug-card, .tpw-comment-card');
  const panels = seen('.tpw-outline, .tpw-versions');
  const [a, b] = [cards, panels].map((all) => all.map((e) => e.getBoundingClientRect()));
  return {
    cards: cards.map((c) => (c.querySelector('.tpw-sug-what, .tpw-cc-body') ?? c.querySelector('textarea')).textContent).sort(),
    panels: panels.length,
    meet: a.some((x) => b.some((y) => x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom)),
  };
}"""
BOTH = ['Format: bold', 'Which one?']


def reviewed(ed, width, rtl=False):
    """A document whose second paragraph has a comment and a suggestion on all
    of it, with the caret in the first."""
    ed.page.set_viewport_size({'width': width, 'height': 800})
    fresh(ed, 'Title', TEXT, *['More'] * 8, query='versionPause=600000')
    if rtl:
        ed.js("document.documentElement.dir = 'rtl'")
    r = ed.leaf('The')
    ed.select(r['start'], r['start'] + r['len'])
    ed.press('Mod+b')
    ed.js('tpw.comments.beginComment()')
    ed.type('Which one?')
    ed.press('Mod+Enter')
    ed.caret('Title')
    settle(ed)


def over(ed):
    settle(ed)
    return ed.js(OVER)


def focus_in(ed, selector):
    return ed.js('(s) => Boolean(document.activeElement?.closest(s))', selector)


def click_beside(ed, panel):
    """Clicks the commented text where the panel leaves some of it free."""
    at = ed.js("""(panel) => {
      const p = document.querySelector(panel).getBoundingClientRect();
      for (const r of document.querySelector('#editor .tpw-comment-on').getClientRects()) {
        for (let x = r.left + 2; x < r.right - 2; x += 4) {
          const y = (r.top + r.bottom) / 2;
          if ((x < p.left - 2 || x > p.right + 2) && document.elementFromPoint(x, y)?.closest('.tpw-comment-on')) return [x, y];
        }
      }
      return null;
    }""", panel)
    assert at, 'some of the text shows beside the panel'
    ed.page.mouse.click(*at)


@test
def the_caret_leaves_a_panel_over_the_text_and_its_cards_wait(ed):
    for width in (390, 560, 640, 800):
        for rtl in (False, True):
            reviewed(ed, width, rtl)
            for name, panel in PANELS.items():
                said = f'{width}{" rtl" if rtl else ""} {name}'
                # The outline is at the other side, which leaves the cards room
                # earlier.
                room = width >= {'outline': 640, 'versions': 800}[name]
                want = {'cards': BOTH if room else [], 'panels': 1, 'meet': False}
                ed.js(f'tpw.ed.ui.{name}.open()')
                ed.press('ArrowDown')
                settle(ed)
                eq(ed.js('tpw.comments.active !== null'), True, 'the caret is in the comment')
                eq(over(ed), want, f'{said}: the caret went there')
                eq(focus_in(ed, '#editor'), True, said)
                ed.js(f'tpw.ed.ui.{name}.close()')
                eq(over(ed), {'cards': BOTH, 'panels': 0, 'meet': False}, f'{said}: closed')
                ed.js(f'tpw.ed.ui.{name}.open({{ focus: true }})')
                eq(over(ed), want, f'{said}: opened over the cards')
                eq(focus_in(ed, panel), True, said)
                ed.press('Escape')
                eq(over(ed), {'cards': BOTH, 'panels': 0, 'meet': False}, f'{said}: closed with a key')
                eq(focus_in(ed, '#editor'), True, said)
                ed.caret('Title')


@test
def a_card_asked_for_closes_the_panel_it_would_lie_under(ed):
    for width, rtl in ((390, False), (560, True)):
        reviewed(ed, width, rtl)
        there = {'cards': BOTH, 'panels': 0, 'meet': False}
        for name, panel in PANELS.items():
            said = f'{width} {name}'
            opens = f'tpw.ed.ui.{name}.open()'
            ed.js(opens)
            click_beside(ed, panel)
            eq(over(ed), there, f'{said}: a click on the text')
            eq(focus_in(ed, '#editor'), True, said)
            ed.caret('Title')
            ed.js(opens)
            ed.press('ArrowDown')
            settle(ed)
            ed.press('Alt+F12')
            eq(focus_in(ed, '.tpw-sug-card, .tpw-comment-card'), True, f'{said}: the key that goes to the card')
            # That is the one card in use now.
            eq(over(ed), {**there, 'cards': ['Which one?']}, said)
            ed.press('Escape')
            ed.caret('Title')
            ed.js(opens)
            ed.js('tpw.suggestions.next()')
            eq(over(ed), there, f'{said}: the next suggestion')
            ed.caret('Title')


@test
def a_comment_half_written_waits_under_a_panel(ed):
    for name, panel in PANELS.items():
        # The first comment of a document, which has no column of cards yet.
        ed.page.set_viewport_size({'width': 390, 'height': 800})
        fresh(ed, 'Title', TEXT, mode='edit', query='versionPause=600000')
        ed.js(f'tpw.ed.ui.{name}.open()')
        pick(ed, 'The', 'Berlin')
        ed.press('Mod+Alt+m')
        eq(over(ed), {'cards': [''], 'panels': 0, 'meet': False}, name)
        ed.type('Which')
        # From a button that leaves the keyboard where it is.
        ed.js(f'tpw.ed.ui.{name}.open()')
        eq(over(ed), {'cards': [], 'panels': 1, 'meet': False}, name)
        eq(focus_in(ed, '#editor'), True, 'not in a field that is gone')
        ed.js(f'tpw.ed.ui.{name}.close()')
        eq(over(ed)['cards'], [''], name)
        eq(ed.js("document.querySelector('.tpw-cc-new').value"), 'Which')
        ed.page.click('.tpw-cc-new')
        ed.type(' one?')
        ed.press('Mod+Enter')
        eq(over(ed)['cards'], ['Which one?'], name)


@test
def the_cards_of_an_earlier_version_wait_too(ed):
    reviewed(ed, 390)
    ed.js("tpw.ed.ui.versions.save('Start')")
    ed.js('tpw.ed.ui.versions.open()')
    ed.page.locator('.tpw-versions-item', has_text='Start').click()
    ed.page.wait_for_function("document.querySelector('.tpw-versions').hidden")
    old = "document.querySelector('.tpw-version')"
    ed.js("""() => { const v = tpw.ed.ui.versions.shown; v.focus(); v.setSelection(v.leaves[1].start + 2, v.leaves[1].start + 2); }""")
    settle(ed)
    eq(ed.js(f'({OVER})({old})')['cards'], BOTH)
    ed.page.click('.tpw-version-list')
    settle(ed)
    eq(ed.js(f'({OVER})({old})')['cards'], [], 'the list lies over them')
    ed.js('tpw.ed.ui.versions.close()')
    settle(ed)
    eq(ed.js(f'({OVER})({old})')['cards'], BOTH)


if __name__ == '__main__':
    run()
