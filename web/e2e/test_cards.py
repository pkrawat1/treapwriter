"""The margin column that comment and suggestion cards share, as a person who
writes and reviews at the same time sees it: the order of the cards, which
one is in use, and what the keyboard reaches after a button on one."""
from harness import test, eq, run
from test_collab import open_collab, place, leaf, wait_converged
from test_suggest import fresh

TEXT = 'The report shows that revenue grew in every region while costs stayed flat and the office in Berlin opened ahead of plan.'
CARDS = """[...document.querySelectorAll('.wg-sug-card, .wg-comment-card')]
  .map((c) => [c.getBoundingClientRect().top, (c.querySelector('.wg-sug-what') ?? c.querySelector('.wg-cc-body')).textContent, c.classList.contains('wg-active')])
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
    ed.page.click('.wg-sug-card:has-text("bold") .wg-sug-what')
    eq(active(ed), ['Format: bold'])
    ed.page.click('.wg-comment-card .wg-cc-body')
    eq(active(ed), ['Which one?'], 'one card of the column at a time')
    click_text(ed, 'Another')
    eq(active(ed), [])
    ed.page.click('.wg-sug-card:has-text("bold") .wg-sug-what')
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
    ed.js('wg.view.scroller.scrollTop = 0')
    settle(ed)
    ed.page.click('.wg-comment-card .wg-cc-body')
    eq(active(ed), ['Which one?'], 'and not the suggestion that is there too')
    eq(ed.sel(), {'anchor': at, 'head': at + 6})
    eq(ed.js('getSelection().toString()'), 'Berlin')
    assert ed.js('wg.view.hasFocus()'), 'as after a click on a suggestion'
    ed.page.click('.wg-sug-card .wg-sug-what')
    eq(active(ed), ['Format: bold'], 'nor the comment')
    # Someone who goes to answer keeps the place they are writing at.
    ed.caret('Title')
    ed.page.click('.wg-comment-card .wg-cc-reply-input')
    eq(active(ed), ['Which one?'])
    ed.type('That one')
    eq(ed.js("document.querySelector('.wg-cc-reply-input').value"), 'That one')
    eq(ed.sel()['anchor'], ed.leaf('Title')['start'])


@test
def a_long_name_leaves_the_buttons_of_a_card_where_they_are(ed):
    fresh(ed, 'Title', TEXT, 'End')
    boxes = """() => [...document.querySelectorAll('.wg-comment-card, .wg-sug-card')].map((card) => {
      const box = (s) => card.querySelector(s)?.getBoundingClientRect();
      const [c, by, act] = [card.getBoundingClientRect(), box('.wg-cc-author, .wg-sug-author'), box('.wg-cc-actions')];
      return { by: by.right <= (act?.left ?? c.right), top: !act || Math.abs(act.top - by.top) < 6, wide: card.scrollWidth > card.clientWidth };
    })"""
    for name in ['Alice', 'Dr. Maximiliana Konstantinopoulou-Featherstonehaugh', 'Donaudampfschifffahrtsgesellschaftskapitaen']:
        ed.js("""(name) => {
          wg.comments.user = { id: name, name };
          wg.suggestions.authors = { name: () => name };
        }""", name)
        comment(ed, 'The', 'Berlin', name)
        ed.js("(name) => wg.comments.reply([...wg.comments.store.threads.keys()].at(-1), name)", name)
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
    eq(ed.js("[...document.querySelectorAll('.wg-cc-author, .wg-sug-author')].map((e) => e.textContent)"), ['Alice', 'Alice'])


@test
def undo_works_right_after_a_button_on_a_comment(ed):
    fresh(ed, 'Title', TEXT, 'End', mode='edit')
    comment(ed, 'The', 'Berlin', 'Which one?')
    ed.page.click('.wg-comment-card .wg-cc-delete')
    settle(ed)
    eq(ed.js(CARDS), [])
    ed.press('Mod+z')
    settle(ed)
    eq([text for _, text, _ in ed.js(CARDS)], ['Which one?'])
    ed.page.click('.wg-comment-card .wg-cc-resolve')
    settle(ed)
    eq(ed.js(CARDS), [])
    assert ed.js('wg.view.hasFocus()'), 'the text has the keyboard again'


@test
def cards_over_a_narrow_page_do_not_cover_each_other_and_stay_on_screen(ed):
    fresh(ed, 'Title', *[f'Line {i} with a budget word' for i in range(14)], *['More'] * 30)
    ed.page.set_viewport_size({'width': 390, 'height': 700})
    boxes = """[...document.querySelectorAll('.wg-sug-card, .wg-comment-card')].map((c) => {
      const r = c.getBoundingClientRect(), s = wg.view.scroller.getBoundingClientRect();
      return [r.top, r.bottom, r.top >= s.top && r.bottom <= s.bottom];
    }).sort((a, b) => a[0] - b[0])"""
    pick(ed, 'Line 3', 'budget')
    ed.press('Backspace')
    pick(ed, 'Line 3', 'budget')
    ed.js('wg.comments.beginComment()')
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
      const { scroller } = wg.view;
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
      const { editor, view } = wg;
      view.applyUntracked(() => {
        const rows = view.index.leavesIn(0, editor.len());
        rows.forEach((r, i) => ['shows', 'grew', 'Berlin'].forEach((word, k) => {
          const at = r.start + r.text.indexOf(word);
          editor.setMarkAttr(at, at + word.length, 'del', `s${i}x${k}:1:${(1e12).toString(36)}`, 0, 0);
        }));
      });
    }""")
    settle(ed)
    eq(ed.js('wg.suggestions.count()'), 180)
    measure = """(at) => new Promise((done) => {
      const { scroller } = wg.view;
      scroller.scrollTop = at * (document.querySelector('.wg-page').offsetHeight - scroller.clientHeight);
      let n = 6;
      const next = () => (--n ? requestAnimationFrame(next) : done((() => {
        const s = scroller.getBoundingClientRect();
        const on = (el) => { const r = el.getBoundingClientRect(); return r.bottom > s.top && r.top < s.bottom; };
        const texts = new Set([...document.querySelectorAll('#editor [data-sug]')].filter(on).map((e) => e.dataset.sug));
        const cards = [...document.querySelectorAll('.wg-sug-card')].filter(on).map((c) => c.dataset.sug);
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
    assert ed.js('wg.view.hasFocus()'), 'no card at the caret'
    ed.caret('One', 5)
    ed.press('Alt+F12')
    first = ['Accept', 'Suggestion by Alice: Delete \u201cflat\u201d']
    eq(ed.js(focus), first)
    ed.press('Tab')
    eq(ed.js(focus), ['Reject', first[1]])
    ed.press('Tab')
    eq(ed.js(focus), ['Accept', 'Suggestion by Alice: Format: bold'], 'the next one in the text')
    ed.press('Escape')
    assert ed.js('wg.view.hasFocus()')
    ed.press('Alt+F12')
    ed.press('Enter')
    assert ed.js('wg.view.hasFocus()')
    eq(ed.texts()[1], 'One  fee in Berlin, ahead of plan.')
    ed.press('Mod+z')
    eq(ed.texts()[1], 'One flat fee in Berlin, ahead of plan.')
    ed.caret('One', 28)
    ed.press('Alt+F12')
    ed.type('Yes')
    eq(ed.js("[document.activeElement.className, document.activeElement.value]"), ['wg-cc-reply-input', 'Yes'])
    eq(ed.js(focus)[1], 'Comment by Alice: Really?')
    ed.press('Mod+Enter')
    settle(ed)
    eq(ed.js("[...document.querySelectorAll('.wg-cc-reply .wg-cc-body')].map((e) => e.textContent)"), ['Yes'])
    eq(ed.js("document.activeElement.className"), 'wg-cc-reply-input', 'ready for more')
    ed.press('Escape')
    assert ed.js('wg.view.hasFocus()')


@test
def a_reply_is_written_on_while_a_peer_answers_and_edits_the_text(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0')
    r = leaf(p, 'bob', 'Each ')
    at = r['text'].index('hub')
    place(p, 'bob', 'Each ', at, at + 3)
    p.click('[data-client=bob] .wg-comment-btn')
    ed.type('What is a hub?')
    ed.press('Mod+Enter')
    p.click('[data-client=bob] .wg-cc-reply-input')
    ed.type('An answr')
    ed.press('ArrowLeft')
    p.evaluate("() => { window.field = document.activeElement; }")
    p.wait_for_function("wgc.clients.get('alice').comments.anchors.size === 1")
    p.evaluate("""(at) => {
      const { comments, view } = wgc.clients.get('alice');
      comments.reply([...comments.anchors.keys()][0], 'The server');
      // A command would take the page's one focus to her editor.
      view.applyUntracked((editor) => editor.applyEdit(at + 1, at + 1, 'uuu', 1, 0, 0));
    }""", r['start'] + at)
    p.wait_for_selector('[data-client=bob] .wg-cc-reply:has-text("The server")')
    p.wait_for_function("document.querySelector('[data-client=bob] .wg-cc-quote')?.textContent === 'huuuub'")
    ed.type('e')
    eq(p.evaluate('[document.activeElement === field, field.isConnected, field.value]'), [True, True, 'An answer'])


@test
def a_comment_half_written_waits_while_its_writer_edits_the_text(ed):
    fresh(ed, 'Title', TEXT, 'End', mode='edit')
    pick(ed, 'The', 'Berlin')
    ed.page.click('#comment-btn')
    ed.type('Which one? There are two offices there, and only one of them has opened as far as I know.')
    settle(ed)
    field = "[document.querySelector('.wg-cc-new')].map((f) => [f.value.length, f.scrollHeight <= f.clientHeight])[0]"
    eq(ed.js(field), [89, True], 'all of it shows')
    ed.press('Escape')
    assert ed.js('wg.view.hasFocus()')
    ed.caret('The', 4)
    ed.type('new ')
    settle(ed)
    eq(ed.js(field), [89, True])
    ed.page.click('.wg-cc-submit')
    settle(ed)
    eq(ed.js("[document.querySelector('.wg-comment-on').textContent, document.querySelector('.wg-cc-quote').textContent]"), ['Berlin', 'Berlin'])
    # One nobody has written anything in goes, as does one whose words went.
    composer = "document.querySelector('.wg-comment-composer') !== null"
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
    ed.page.click('.wg-cc-reply-input')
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
      return [el.classList.contains('wg-sug-active'), clear(el), clear(el, '::before'), clear(el.querySelector('del'))];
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
              const { view, comments } = wgc.clients.get('alice');
              window.wg = { view, comments, editor: view.editor };
              view.focus();
            }""")
        first = ed.js('wg.view.leaves[0].text.slice(0, 5)')
        r = ed.leaf(first)
        for i in range(5):
            ed.js('(a) => wg.comments.addComment(a.text, a.from, a.from + 2)', {'text': f'Number {i}', 'from': r['start'] + 3 * i})
        settle(ed)
        ed.page.click('.wg-comment-card:has-text("Number 0") .wg-cc-resolve')
        ed.js('wg.comments.focusThread([...wg.comments.anchors.keys()].at(-1))')
        settle(ed)
        box = "(s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.top, r.bottom]; }"
        top, bottom = ed.js(box, '.wg-cc-toggle')
        assert top >= ed.js(box, '.wg-scroller')[0], 'not under the toolbar'
        assert ed.js(CARDS)[0][0] >= bottom, 'no card over it'


@test
def a_card_over_a_narrow_page_goes_when_the_caret_does(ed):
    """And a peer's typing neither opens one nor closes the one in use."""
    p = open_collab(ed.page, ed.backend, 'latency=0')
    r = leaf(p, 'bob', 'Each ')
    at = r['text'].index('hub')
    shown = "[...document.querySelectorAll('[data-client=bob] .wg-comment-card, [data-client=bob] .wg-sug-card')].map((c) => (c.querySelector('.wg-sug-what') ?? c.querySelector('.wg-cc-body')).textContent)"
    place(p, 'bob', 'Each ', at, at + 3)
    p.click('[data-client=bob] .wg-comment-btn')
    ed.type('What is a hub?')
    ed.press('Mod+Enter')
    settle(ed)
    eq(p.evaluate(shown), ['What is a hub?'])
    p.evaluate("""() => { const v = wgc.clients.get('alice').view; v.command((ctx) => { ctx.editor.applyEdit(0, 0, 'New: ', 1, 0, 0); return { anchor: 0, head: 0 }; }, 'edit'); }""")
    wait_converged(p)
    settle(ed)
    eq(p.evaluate(shown), ['What is a hub?'])
    place(p, 'bob', 'Move the', 3)
    settle(ed)
    eq(p.evaluate(shown), [], 'the card is off the text')
    p.evaluate("() => { const v = wgc.clients.get('bob').view; v.setMode('suggest'); }")
    ed.type('typed')
    settle(ed)
    eq(p.evaluate(shown), [], 'nothing over what is being typed')
    p.evaluate("""() => { const v = wgc.clients.get('alice').view; v.command((ctx) => { ctx.editor.applyEdit(0, 0, 'More: ', 1, 0, 0); return { anchor: 0, head: 0 }; }, 'edit'); }""")
    wait_converged(p)
    settle(ed)
    eq(p.evaluate(shown), [], 'nor when a peer types')


if __name__ == '__main__':
    run()
