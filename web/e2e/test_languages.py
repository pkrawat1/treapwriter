"""Writing in other languages and on other keyboards: input methods beyond what
test_composition.py has, right-to-left text, and the letters of other scripts.

The compositions are simulated as in test_composition.py. Two things here are
made up from what is known of a browser and were not observed in one: that
Safari ends a composition before the keydown of the Enter or Escape that ended
it, which then has only its keyCode 229 to tell, and that Ctrl+Alt can reach a
page on Windows with no AltGraph state.
"""
from harness import test, eq, run, MOD
from test_composition import cdp, comp, commit, ime_key, runs
from test_collab import open_collab, leaf, place, texts, wait_converged, PARA2, PARA3

SPELL = """(a) => {
  const v = tpw.view;
  const l = v.leaves.find((r) => r.text.includes(a.word));
  const from = l.start + l.text.indexOf(a.word);
  const [p, q] = [v.posToDom(from), v.posToDom(from + a.word.length)];
  v.focus();
  v.setCaret(from + a.word.length);
  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', a.text);
  v.root.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertReplacementText', dataTransfer, bubbles: true, cancelable: true,
    targetRanges: [new StaticRange({ startContainer: p.node, startOffset: p.offset, endContainer: q.node, endOffset: q.offset })] }));
}"""

KEY = """(k) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, composed: true, ...k });
  document.activeElement.dispatchEvent(e);
  return e.defaultPrevented;
}"""


def load(ed, html, mode='edit', query=''):
    ed.open(query)
    ed.js("""(a) => {
      tpw.ed.setHTML(a.html);
      tpw.view.setMode(a.mode);
      tpw.view.focus();
      tpw.view.setCaret(tpw.view.index.firstLeaf().start);
    }""", {'html': html, 'mode': mode})


def on_windows(ed):
    ed.page.add_init_script("Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'Win32' })")


def look(ed):
    return ed.js("tpw.view.index.leavesIn(0, tpw.editor.len()).map((r) => [r.text, r.spans.map(([n, , m, a]) => [n, m, Object.keys(a ?? {})])])")


# --- input methods -----------------------------------------------------------


@test
def composing_over_several_blocks_is_one_undo_step(ed):
    for first, last in (('Lists', 'Numbered'), ('Bullets', 'Enter')):
        ed.open()
        before = ed.texts()
        ed.select(ed.leaf(first)['start'] + 2, ed.leaf(last)['start'] + 3)
        s = cdp(ed)
        comp(s, 'に')
        commit(s, '日本')
        ed.type('x')
        assert any('日本x' in t for t in ed.texts()), ed.texts()
        ed.press('Mod+z')
        eq(ed.texts(), before, 'one press brings all of it back')
        ed.press('Mod+Shift+z')
        assert any('日本x' in t for t in ed.texts()), ed.texts()


@test
def a_peer_writing_meanwhile_leaves_that_one_step(ed):
    p = open_collab(ed.page, ed.backend)
    before = texts(p, 'alice')
    a, b = leaf(p, 'alice', PARA2), leaf(p, 'alice', PARA3)
    place(p, 'alice', PARA2, 5, b['start'] + 4 - a['start'])
    s = p.context.new_cdp_session(p)
    comp(s, 'に')
    p.evaluate("(at) => tpwc.edit('bob', at, at, 'Bob ')", leaf(p, 'bob', 'Collaborating')['start'])
    p.wait_for_function("tpwc.clients.get('alice').view.leaves[0].text.startsWith('Bob ')")
    comp(s, 'にほ')
    commit(s, '日本')
    wait_converged(p)
    assert any('日本' in t for t in texts(p, 'alice')), texts(p, 'alice')
    p.keyboard.press(f'{MOD}+z')
    # The mock's peers part when a deletion of several blocks is undone,
    # typed over or composed over.
    if ed.backend == 'wasm':
        wait_converged(p)
    eq(texts(p, 'alice'), ['Bob ' + before[0], *before[1:]])


@test
def a_composition_that_is_cancelled_over_several_blocks_is_one_undo_step(ed):
    load(ed, '<p>one</p><p>two</p>')
    ed.select(ed.leaf('one')['start'] + 1, ed.leaf('two')['start'] + 1)
    s = cdp(ed)
    comp(s, 'に')
    comp(s, '')
    ed.page.wait_for_timeout(50)
    eq(ed.texts(), ['owo'])
    ed.press('Mod+z')
    eq(ed.texts(), ['one', 'two'])


@test
def suggested_text_composed_over_several_blocks_goes_where_typed_text_does(ed):
    got = []
    for how in ('typed', 'composed'):
        load(ed, '<p>one <b>two</b></p><p>three</p><p>four</p>', 'suggest')
        ed.select(ed.leaf('one')['start'] + 4, ed.leaf('four')['start'] + 2)
        if how == 'typed':
            ed.type('日本')
        else:
            s = cdp(ed)
            comp(s, 'に')
            commit(s, '日本')
        ed.page.wait_for_timeout(50)
        got.append([look(ed), ed.sel()])
        ed.press('Mod+z')
        eq(look(ed)[0][1], [[4, 0, []], [3, 1, []]], how)
    eq(got[1], got[0])


@test
def enter_and_escape_of_an_input_method_leave_the_fields_alone(ed):
    ed.open()
    s = cdp(ed)
    at = lambda: ed.js("document.activeElement.className")
    # The address of a link.
    ed.caret('This page', 3)
    ed.press('Mod+k')
    ed.page.wait_for_selector('.tpw-link-url')
    comp(s, 'に')
    ime_key(s, 'Escape')
    eq(at(), 'tpw-link-url')
    commit(s, 'に')
    ed.press('Escape')
    # What a picture shows.
    ed.js("""() => {
      const r = tpw.view.leaves.find((r) => r.atom?.type === 'image');
      tpw.view.setSelection(r.start, r.start + r.len);
    }""")
    ed.page.focus('.tpw-image-alt')
    for key in ('Enter', 'Escape'):
        comp(s, 'に')
        ime_key(s, key)
        eq(at(), 'tpw-image-alt', key)
        commit(s, '日')
    eq(ed.js("document.querySelector('.tpw-image-alt').value"), 'sample日日')
    ed.press('Enter')
    assert any('sample日日' in t for t in ed.texts()), ed.texts()


@test
def the_key_that_ended_a_composition_in_safari_does_nothing_more(ed):
    load(ed, '<p>the one and the other and the last</p>')
    label = lambda: ed.js("document.querySelector('.tpw-find-count').textContent")
    ed.press('Mod+f')
    s = cdp(ed)
    comp(s, 'th')
    commit(s, 'the')
    ed.page.wait_for_function("document.querySelector('.tpw-find-count').textContent.includes('4')")
    was = label()
    ime_key(s, 'Enter')
    ed.page.wait_for_timeout(50)
    eq(label(), was, 'the search stays where it is')
    ime_key(s, 'Escape')
    assert ed.js('tpw.find.isOpen')
    ed.press('Enter')
    ed.page.wait_for_timeout(50)
    assert label() != was, 'a plain Enter goes on'
    ed.press('Escape')
    # A new comment.
    ed.select(ed.leaf('the')['start'], ed.leaf('the')['start'] + 3)
    ed.page.click('#comment-btn')
    ed.page.wait_for_selector('.tpw-cc-new')
    comp(s, 'に')
    commit(s, '日')
    ime_key(s, 'Escape')
    eq(ed.js("document.activeElement.className"), 'tpw-cc-new')


@test
def the_accent_menu_of_a_mac_replaces_the_letter_that_was_held(ed):
    """The menu composes over the letter in front of the caret."""
    for mode in ('edit', 'suggest'):
        load(ed, '<p>x <b>caf</b> y</p>', mode)
        ed.caret('x', 5)
        ed.type('e')
        s = cdp(ed)
        s.send('Input.imeSetComposition', {'text': 'é', 'selectionStart': 1, 'selectionEnd': 1, 'replacementStart': 5, 'replacementEnd': 6})
        commit(s, 'é')
        ed.type('s')
        eq(ed.texts(), ['x cafés y'], mode)
        eq(sum(n for n, marks, _ in look(ed)[0][1] if marks), 5, 'all of it bold')


# --- keyboards ---------------------------------------------------------------


@test
def ctrl_alt_types_what_the_layout_has_there(ed):
    on_windows(ed)
    load(ed, '<p>words</p>')
    ed.select(ed.leaf('words')['start'], ed.leaf('words')['start'] + 5)
    mods = {'ctrlKey': True, 'altKey': True}
    for name, key, code in (('German', 'µ', 'KeyM'), ('German', '²', 'Digit2'), ('Polish', 'ż', 'KeyZ'), ('Spanish', '#', 'Digit3'), ('French', '{', 'Digit4'), ('a comma on AZERTY', ',', 'KeyM')):
        for altgr in (True, False):
            taken = ed.js(KEY, {'key': key, 'code': code, 'modifierAltGraph': altgr, **mods})
            eq(taken, False, f'{name} {key}')
    eq(ed.js("document.querySelectorAll('.tpw-cc-new').length"), 0, 'no comment was begun')
    eq(ed.leaves()[0][0], 0, 'and no heading made')
    # Where the layout has nothing there, the keys are the shortcut they are in Word.
    for key, code, kind in (('é', 'Digit2', 2), ('"', 'Digit3', 3), ('1', 'Digit1', 1), ('ě', 'Digit2', 2)):
        eq(ed.js(KEY, {'key': key, 'code': code, **mods}), True, key)
        eq(ed.leaves()[0][0], kind, key)
    for key, code in (('m', 'Semicolon'), ('ь', 'KeyM')):
        eq(ed.js(KEY, {'key': key, 'code': code, **mods}), True, key)
        ed.page.wait_for_selector('.tpw-cc-new')
        ed.press('Escape')
        ed.page.wait_for_function("!document.querySelector('.tpw-cc-new')?.checkVisibility()")


@test
def the_find_bars_alt_keys_are_the_letters_and_not_their_places(ed):
    on_windows(ed)
    ed.open()
    ed.js('tpw.find.open()')
    pressed = lambda: ed.js("tpw.find.options.matchCase")
    eq(ed.js(KEY, {'key': 'c', 'code': 'KeyI', 'altKey': True}), True, 'C on Dvorak')
    eq(pressed(), True)
    eq(ed.js(KEY, {'key': 'j', 'code': 'KeyC', 'altKey': True}), False, 'J on Dvorak')
    eq(ed.js(KEY, {'key': 'с', 'code': 'KeyC', 'altKey': True}), True, 'Russian')
    eq(pressed(), False)


# --- right to left -----------------------------------------------------------

TABLE = '<table dir="rtl"><tr><td>אב</td><td>גד</td></tr><tr><td></td><td></td></tr></table>'


@test
def a_line_with_no_letter_in_a_right_to_left_table_reads_as_the_table(ed):
    load(ed, '<p>z</p><table><tr><td>a</td><td>b</td></tr><tr><td></td><td></td></tr></table>')
    ed.js("""() => {
      const at = tpw.editor.tableAt(tpw.view.leaves[1].start).index;
      tpw.view.applyUntracked((e, ctx) => e.setBlockAttrAt(at, 'dir', 'rtl', ctx.author, ctx.now()));
    }""")
    way = lambda: ed.js("tpw.view.leaves.slice(1, 5).map((r) => getComputedStyle(r.el).direction)")
    eq(way(), ['ltr', 'ltr', 'rtl', 'rtl'], 'the empty cells')
    ed.js('tpw.view.setCaret(tpw.view.leaves[3].start)')
    ed.type('12')
    eq(way(), ['ltr', 'ltr', 'rtl', 'rtl'], 'a number')
    ed.type('x')
    eq(way(), ['ltr', 'ltr', 'ltr', 'rtl'], 'a letter has its own')
    # The arrows go through an empty cell and do not turn back in it.
    ed.js('tpw.view.setCaret(tpw.view.leaves[4].start)')
    ed.press('ArrowRight')
    ed.page.wait_for_timeout(50)
    row = ed.js("(({ start, len }) => ({ start, len }))(tpw.view.leaves[3])")
    eq(ed.sel()['head'], row['start'] + row['len'], 'Right is back')


@test
def files_say_the_direction_of_lines_that_have_no_letter(ed):
    """Only this editor lets them follow the line before."""
    if ed.backend == 'mock':
        html = '<p>שלום</p><p>123</p><p>abc</p><p>456</p>'
        want = ['rtl', 'ltr']
    else:
        html = f'<p>שלום</p><p>123</p>{TABLE}<p>abc</p><p>456</p>'
        want = ['rtl', 'ltr']
    load(ed, html)
    out = ed.js("""async () => {
      const [{ documentIR }, { irToHtmlDocument }] = await Promise.all([import('/src/export/doc-io.js'), import('/src/export/html.js')]);
      const page = new DOMParser().parseFromString(irToHtmlDocument(documentIR(tpw.view.index)), 'text/html');
      return [...page.querySelectorAll('body > p')].filter((p) => /^\\d+$/.test(p.textContent)).map((p) => p.dir || 'ltr');
    }""")
    eq(out, want)


@test
def a_saved_page_is_in_the_language_of_the_editor(ed):
    ed.open()
    lang = lambda: ed.js("new DOMParser().parseFromString(tpwExport.toHtml(), 'text/html').documentElement.getAttribute('lang')")
    eq(lang(), 'en', 'what the page says')
    ed.js("tpw.view.root.parentNode.lang = 'ja'")
    eq(lang(), 'ja', 'what is said nearer to the text')
    ed.js("""() => {
      tpw.view.root.parentNode.removeAttribute('lang');
      document.documentElement.removeAttribute('lang');
    }""")
    eq(lang(), None, 'nothing is known')


@test
def the_arrow_keys_follow_the_buttons_of_a_right_to_left_page(ed):
    ed.open()
    ed.js("document.documentElement.dir = 'rtl'")
    ed.page.focus('#mark-i')
    left = lambda: ed.js("document.activeElement.getBoundingClientRect().left")
    was = left()
    ed.press('ArrowRight')
    eq(ed.js('document.activeElement.id'), 'mark-b')
    assert left() > was
    ed.press('ArrowLeft')
    ed.press('ArrowLeft')
    eq(ed.js('document.activeElement.id'), 'mark-u')
    assert left() < was


@test
def words_and_numbers_of_a_right_to_left_page_keep_their_order(ed):
    """The phrases are English until the host sets others."""
    ed.open()
    ed.js("document.documentElement.dir = 'rtl'")
    ed.press('Mod+f')
    ed.type('the')
    ed.page.wait_for_function("/\\d of \\d/.test(document.querySelector('.tpw-find-count').textContent)")
    ed.page.wait_for_function("document.querySelector('#wordcount').textContent")
    # Where the first and the last character of the text are drawn.
    ends = """(sel) => {
      const node = document.createTreeWalker(document.querySelector(sel), NodeFilter.SHOW_TEXT).nextNode();
      const at = (k) => {
        const r = document.createRange();
        r.setStart(node, k);
        r.setEnd(node, k + 1);
        return r.getBoundingClientRect().left;
      };
      return [at(0), at(node.length - 1)];
    }"""
    for sel in ('.tpw-find-count', '#wordcount'):
        first, last = ed.js(ends, sel)
        assert first < last, (sel, first, last)


@test
def labels_that_end_in_dots_end_in_them_in_a_right_to_left_page(ed):
    """The phrases are English until the host sets others."""
    ed.page.set_viewport_size({'width': 1400, 'height': 900})
    ed.open('versionPause=600000')
    ed.js("document.documentElement.dir = 'rtl'")
    # The texts that end in dots which are not drawn after their first letter.
    wrong = r"""() => {
      const out = [];
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const end = n.data.trimEnd().length;
        if (!/(\.\.\.|\u2026)$/.test(n.data.slice(0, end)) || !n.parentElement.getClientRects().length) continue;
        const left = (k) => {
          const r = document.createRange();
          r.setStart(n, k);
          r.setEnd(n, k + 1);
          return r.getBoundingClientRect().left;
        };
        window.seenDots = (window.seenDots ?? 0) + 1;
        if (left(end - 1) < left(0)) out.push(n.data);
      }
      return out;
    }"""
    seen = lambda: ed.js('window.seenDots ?? 0')
    ed.page.click('[data-cmd=break]')
    eq([ed.js(wrong), seen()], [[], 3], 'the menu of the toolbar')
    ed.press('Escape')
    ed.page.click('#file-btn')
    eq([ed.js(wrong), seen()], [[], 8], 'the menu of files')
    ed.press('Escape')
    ed.caret(ed.texts()[1][:6], 0)
    ed.type('1. ')
    ed.page.click('.tpw-dom li', button='right')
    eq([ed.js(wrong), seen()], [[], 9], 'the menu of a numbered list')
    ed.press('Escape')
    # What is only read while something is looked for.
    ed.js("tpw.ed.ui.outline.open(); tpw.ed.ui.versions.open()")
    ed.js("tpw.ed.ui.versions.save('One')")
    ed.page.locator('.tpw-versions-item', has_text='One').click()
    ed.page.wait_for_function('tpw.ed.ui.versions.shown')
    ed.js("""async () => {
      const { t } = await import('/src/dom/phrases.js');
      for (const [selector, key] of [['.tpw-outline-empty', 'toc.reading'], ['.tpw-versions-note', 'versions.reading'], ['.tpw-version-change', 'versions.comparing']]) {
        const el = document.querySelector(selector);
        el.hidden = false;
        el.textContent = t(key);
      }
    }""")
    eq([ed.js(wrong), seen()], [[], 13], 'the name of a version, and what is being looked for')


@test
def in_a_page_read_from_the_right_the_cards_are_on_the_other_side_of_the_outline(ed):
    box = "(s) => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; }"
    for width in (1500, 800):
        ed.page.set_viewport_size({'width': width, 'height': 900})
        ed.open()
        ed.js("document.documentElement.dir = 'rtl'")
        r = ed.leaf('This page')
        ed.select(r['start'], r['start'] + 9)
        ed.press('Mod+Alt+KeyM')
        ed.type('a comment')
        ed.press('Mod+Enter')
        ed.js("tpw.ed.ui.outline.open()")
        ed.caret('This page', 3)
        ed.page.wait_for_selector('.tpw-comment-card.tpw-active')
        outline, page = ed.js(box, '.tpw-outline'), ed.js(box, '.tpw-page')
        card = ed.js(box, '.tpw-comment-card.tpw-active')
        assert card[1] <= outline[0], (width, 'a comment', card, outline)
        if width < 1000:
            continue
        assert outline[0] >= page[1] and card[1] <= page[0], (card, page, outline)
        # What is suggested has its card there too.
        ed.js("tpw.view.setMode('suggest')")
        ed.caret('Bullets group', 3)
        ed.type('x')
        ed.page.wait_for_selector('.tpw-sug-card')
        card = ed.js(box, '.tpw-sug-card')
        assert card[1] <= outline[0], (width, 'a suggestion', card, outline)


@test
def a_comment_in_hebrew_ends_with_its_full_stop(ed):
    load(ed, '<p>some words here</p>')
    ed.select(ed.leaf('some')['start'], ed.leaf('some')['start'] + 4)
    ed.page.click('#comment-btn')
    ed.type('שלום עולם.')
    ed.press('Mod+Enter')
    ed.page.wait_for_selector('.tpw-cc-body')
    first, stop = ed.js("""() => {
      const node = document.querySelector('.tpw-cc-body').firstChild;
      return [0, node.length - 1].map((k) => {
        const r = document.createRange();
        r.setStart(node, k);
        r.setEnd(node, k + 1);
        return r.getBoundingClientRect().left;
      });
    }""")
    assert stop < first, (first, stop)


# --- letters -----------------------------------------------------------------


@test
def accents_are_found_however_they_are_written(ed):
    load(ed, '<p>Cafe\u0301 and café and cafe</p>')
    count = lambda q: ed.js("""(q) => {
      tpw.find.open();
      tpw.find.setQuery(q);
      return new Promise((done) => setTimeout(() => done(document.querySelector('.tpw-find-count').textContent), 400));
    }""", q)
    assert '2' in count('café'), count('café')
    assert count('cafe').endswith('1'), count('cafe')
    # Nothing is left behind of what is replaced.
    ed.js("tpw.find.open({ replace: true })")
    ed.js("tpw.find.setQuery('café')")
    ed.js("tpw.find.replaceInput.value = 'tea'")
    ed.page.wait_for_timeout(400)
    ed.js("tpw.find.replaceAll()")
    ed.page.wait_for_function("tpw.editor.textContent(0, tpw.editor.len()).includes('tea')")
    eq(ed.texts(), ['tea and tea and cafe'])


@test
def a_link_ends_at_the_sign_after_it(ed):
    link = lambda: ed.js("tpw.view.leaves[0].spans.flatMap(([, , , a]) => a?.link ?? [])")
    for typed, want in (('参见 https://example.com/a。 ', 'https://example.com/a'), ('请看https://example.com，谢谢 ', 'https://example.com'), ('انظر https://example.com/a؟ ', 'https://example.com/a')):
        load(ed, '<p></p>')
        ed.type(typed)
        eq(link(), [want], typed)
        eq(ed.texts(), [typed])


@test
def a_corrected_word_keeps_its_comment(ed):
    for mode in ('edit', 'suggest'):
        load(ed, '<p>one <b>worrd</b> two</p>')
        start = ed.leaf('one')['start']
        ed.select(start + 4, start + 9)
        ed.page.click('#comment-btn')
        ed.type('hm')
        ed.press('Mod+Enter')
        ed.page.wait_for_selector('.tpw-cc-body')
        ed.js('(m) => tpw.view.setMode(m)', mode)
        ed.js(SPELL, {'word': 'worrd', 'text': 'word'})
        if mode == 'suggest':
            ed.js("tpw.suggestions.acceptAll()")
            ed.page.wait_for_timeout(50)
        eq(look(ed), [['one word two', [[4, 0, []], [4, 1, ['comment']], [4, 0, []]]]], mode)


@test
def two_people_deleting_one_letter_take_away_no_more(ed):
    p = open_collab(ed.page, ed.backend)
    clients = p.evaluate('[...tpwc.clients.keys()]')[:2]
    for n, cluster in enumerate(('👨\u200d👩\u200d👧\u200d👦', '👍🏽', '🇮🇳', 'क्षि', 'e\u0301'), 1):
        place(p, clients[0], PARA2, 0)
        p.keyboard.insert_text(f'<{cluster}>')
        wait_converged(p)
        p.evaluate("(ids) => ids.forEach((id) => tpwc.setOffline(id, true))", clients)
        # One has the caret behind it and the other in front.
        for client, off, key in ((clients[0], 1 + len(cluster.encode('utf-16-le')) // 2, 'Backspace'), (clients[1], 1, 'Delete')):
            place(p, client, PARA2, off)
            p.keyboard.press(key)
        p.evaluate("(ids) => ids.forEach((id) => tpwc.setOffline(id, false))", clients)
        wait_converged(p)
        line = next(t for t in texts(p, clients[0]) if PARA2 in t)
        assert line.startswith('<>' * n + PARA2), (cluster, line)


run()
