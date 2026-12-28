"""Suggestion mode (track changes): the mode menu, struck and underlined
text, the cards that accept and reject, and the places where a suggestion
could slip through untracked (IME, cell selections, the table menu, a
virtualized document, a peer)."""
from harness import test, eq, run, BASE
from test_composition import cdp, comp, commit
from test_images import drag, text_point
from test_collab import open_collab, wait_converged

# [text, 'ins:<author>' and/or 'del:<author>'] for each stretch of a leaf that
# looks the same, from the model.
RUNS = """(prefix) => {
  const r = tpw.view.index.leavesIn(0, tpw.editor.len()).find((x) => x.text.startsWith(prefix));
  if (!r) return null;
  const out = [];
  let pos = 0;
  for (const [len, , , attrs] of r.spans) {
    const text = r.text.slice(pos, pos + len);
    pos += len;
    if (!text) continue;
    const tags = ['ins', 'del'].filter((k) => attrs && attrs[k]).map((k) => k + ':' + attrs[k].split(':')[1]);
    const last = out[out.length - 1];
    if (last && last.slice(1).join() === tags.join()) last[0] += text;
    else out.push([text, ...tags]);
  }
  return out;
}"""

BLOCKS = """() => tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => [b.kind, b.depth, ['ins', 'del', 'split', 'join'].filter((op) => b.attrs?.[op]).join(), b.text.length > 20 ? b.text.slice(0, 20) : b.text])"""


def fresh(ed, *lines, mode='suggest', query=''):
    ed.open(query)
    ed.js("""(a) => {
      tpw.editor.load(a.text, 0);
      tpw.view.refresh();
      tpw.view.setMode(a.mode);
      tpw.view.focus();
      tpw.view.setCaret(tpw.view.index.firstLeaf().start);
    }""", {'text': '\n'.join(lines), 'mode': mode})
    return ed


def runs(ed, prefix):
    return ed.js(RUNS, prefix)


def cards(ed):
    """[author, what] of every card, top to bottom, once the panel is drawn."""
    ed.js('tpw.suggestions.refresh()')
    return ed.js("""[...document.querySelectorAll('.tpw-suggestions .tpw-sug-card')]
      .sort((a, b) => a.offsetTop - b.offsetTop)
      .map((c) => [c.querySelector('.tpw-sug-author').textContent, c.querySelector('.tpw-sug-what').textContent])""")


def pick_mode(ed, choice):
    ed.page.select_option('[data-cmd="mode"]', choice)


def actions(ed):
    """Opens the menu beside the mode select. Which of its entries work."""
    ed.page.click('.tpw-sug-menu-btn')
    return ed.js("[...document.querySelectorAll('.tpw-popup-menu:not([hidden]) [role=menuitem]')].filter((b) => !b.disabled).map((b) => b.textContent)")


def pick_action(ed, name):
    actions(ed)
    ed.page.click(f'.tpw-popup-menu:not([hidden]) [data-action="{name}"]')


@test
def the_toolbar_switches_the_mode_and_typing_becomes_a_suggestion(ed):
    fresh(ed, 'hello world', 'second line', mode='edit')
    sel = ed.page.locator('[data-cmd="mode"]')
    eq([sel.input_value(), sel.get_attribute('aria-label')], ['edit', 'Editing mode'])
    eq(ed.js("[...document.querySelectorAll('[data-cmd=mode] > option')].map((o) => o.textContent)"), ['Editing', 'Suggesting', 'Viewing'])
    pick_mode(ed, 'suggest')
    eq([ed.js('tpw.view.mode'), sel.input_value(), sel.get_attribute('data-mode')], ['suggest', 'suggest', 'suggest'])
    assert ed.js('document.activeElement === tpw.view.root'), 'the text has the focus again'
    ed.caret('hello', 5)
    ed.type(' big')
    eq(runs(ed, 'hello'), [['hello'], [' big', 'ins:1'], [' world']])
    eq(ed.texts(), ['hello big world', 'second line'])
    # Underlined, in a colour of its own, and announced as an insertion.
    look = ed.js("""(() => {
      const el = document.querySelector('#editor ins.tpw-sug-ins');
      const cs = getComputedStyle(el);
      return [el.textContent, cs.textDecorationLine, cs.color !== getComputedStyle(el.parentElement).color, el.dataset.sug.length > 0];
    })()""")
    eq(look, [' big', 'underline', True, True])
    eq(cards(ed), [['Alice', 'Add \u201c big\u201d']])
    pick_mode(ed, 'edit')
    ed.caret('second', 6)
    ed.type('!')
    eq(runs(ed, 'second'), [['second! line']])


@test
def backspace_and_delete_strike_text_and_step_over_it(ed):
    fresh(ed, 'hello world')
    ed.caret('hello', 11)
    for _ in range(5):
        ed.press('Backspace')
    eq(runs(ed, 'hello'), [['hello '], ['world', 'del:1']])
    eq(ed.sel(), {'anchor': ed.leaf('hello')['start'] + 6, 'head': ed.leaf('hello')['start'] + 6})
    look = ed.js("""(() => {
      const el = document.querySelector('#editor del.tpw-sug-del');
      return [el.textContent, getComputedStyle(el).textDecorationLine];
    })()""")
    eq(look, ['world', 'line-through'])
    # The DOM caret is where the model's is, left of the struck word.
    eq(ed.dom_sel()['head'], ed.sel()['head'])
    ed.type('all')
    eq(runs(ed, 'hello'), [['hello '], ['all', 'ins:1'], ['world', 'del:1']])
    eq(cards(ed), [['Alice', 'Replace \u201cworld\u201d with \u201call\u201d']])
    # Delete walks right over the struck word, then strikes nothing more at the end.
    for _ in range(6):
        ed.press('Delete')
    eq(runs(ed, 'hello'), [['hello '], ['all', 'ins:1'], ['world', 'del:1']])
    eq(ed.sel()['head'], ed.leaf('hello')['start'] + 14)
    # Undo takes the typed word back, then the struck letters.
    ed.press('Mod+z')
    eq(runs(ed, 'hello'), [['hello '], ['world', 'del:1']])
    ed.js('for (let i = 0; i < 8 && tpw.view.canUndo(); i++) tpw.view.undo()')
    eq(runs(ed, 'hello'), [['hello world']])


@test
def struck_text_has_a_line_drawn_through_it(ed):
    # Pixels, because a line of no width still has the right computed style.
    fresh(ed, 'some words')
    ed.js("tpw.view.setSelection(tpw.view.leaves[0].start, tpw.view.leaves[0].start + 4)")
    ed.press('Backspace')
    struck = ed.page.locator('#editor del.tpw-sug-del')
    drawn = struck.screenshot(caret='hide')
    ed.js("document.querySelector('#editor del.tpw-sug-del').style.textDecorationLine = 'none'")
    assert struck.screenshot(caret='hide') != drawn


@test
def an_emoji_is_struck_whole(ed):
    fresh(ed, 'a\U0001F600b')
    ed.caret('a', 3)
    ed.press('Backspace')
    eq(runs(ed, 'a'), [['a'], ['\U0001F600', 'del:1'], ['b']])
    eq(ed.sel()['head'], ed.leaf('a')['start'] + 1)
    ed.type('\U0001F680')
    eq(runs(ed, 'a'), [['a'], ['\U0001F680', 'ins:1'], ['\U0001F600', 'del:1'], ['b']])


@test
def typing_over_a_selection_strikes_it_and_adds_the_text_behind(ed):
    fresh(ed, 'hello world', 'next')
    r = ed.leaf('hello')
    ed.select(r['start'] + 6, r['start'] + 11)
    ed.type('you')
    eq(runs(ed, 'hello'), [['hello '], ['world', 'del:1'], ['you', 'ins:1']])
    eq(ed.sel()['head'], r['start'] + 14)
    eq(cards(ed), [['Alice', 'Replace \u201cworld\u201d with \u201cyou\u201d']])


@test
def a_card_accepts_and_rejects_its_suggestion(ed):
    fresh(ed, 'alpha beta gamma', 'second')
    ed.caret('alpha', 6)
    ed.type('NEW ')
    r = ed.leaf('alpha')
    ed.select(r['start'] + 15, r['start'] + 20)
    ed.press('Delete')
    ed.caret('second', 6)
    ed.press('Enter')
    ed.type('third')
    eq(cards(ed), [['Alice', 'Add \u201cNEW \u201d'], ['Alice', 'Delete \u201cgamma\u201d'], ['Alice', 'Add \u201cthird\u201d']])
    # A click on a card selects what it covers.
    ed.page.click('.tpw-sug-card:has-text("Delete")')
    eq(ed.sel(), {'anchor': r['start'] + 15, 'head': r['start'] + 20})
    eq(ed.js("document.querySelector('.tpw-sug-card.tpw-active .tpw-sug-what').textContent"), 'Delete \u201cgamma\u201d')
    assert ed.js("document.querySelector('#editor del.tpw-sug-del').classList.contains('tpw-sug-active')")
    ed.page.click('.tpw-sug-card:has-text("Delete") .tpw-sug-accept')
    eq(ed.texts(), ['alpha NEW beta ', 'second', 'third'])
    eq(len(cards(ed)), 2)
    ed.page.click('.tpw-sug-card:has-text("NEW") .tpw-sug-reject')
    eq(ed.texts(), ['alpha beta ', 'second', 'third'])
    ed.page.click('.tpw-sug-card:has-text("third") .tpw-sug-reject')
    eq(ed.texts(), ['alpha beta ', 'second'])
    eq(cards(ed), [])
    assert ed.js("document.querySelector('.tpw-suggestions').hidden"), 'no suggestions, no panel'
    # Each was one undo step.
    ed.press('Mod+z')
    eq(ed.texts(), ['alpha beta ', 'second', 'third'])
    eq(cards(ed), [['Alice', 'Add \u201cthird\u201d']])


@test
def accept_all_reject_all_and_next_are_in_a_menu_beside_the_mode(ed):
    fresh(ed, 'one', 'two', 'three')
    ed.caret('one', 3)
    ed.type('!')
    ed.caret('three', 0)
    ed.press('Backspace')
    eq(ed.js(BLOCKS), [[0, 0, '', 'one!'], [0, 0, '', 'two'], [0, 0, 'join', 'three']])
    eq(cards(ed), [['Alice', 'Add \u201c!\u201d'], ['Alice', 'Merge paragraphs']])
    # The struck paragraph mark is drawn at the start of the block that would merge.
    eq(ed.js("getComputedStyle(document.querySelector('#editor .tpw-sug-join'), '::before').content"), '"\u00b6" / ""')
    ed.caret('one', 0)
    pick_action(ed, 'next')
    eq(ed.js('tpw.suggestions.active !== null && tpw.suggestions.suggestions.get(tpw.suggestions.active).ins'), '!')
    assert ed.js('document.activeElement === tpw.view.root')
    ed.js('tpw.suggestions.next()')
    eq(ed.js('tpw.suggestions.suggestions.get(tpw.suggestions.active).joins'), 1)
    ed.js('tpw.suggestions.next()')
    eq(ed.js('tpw.suggestions.suggestions.get(tpw.suggestions.active).ins'), '!', 'round the end')
    ed.js('tpw.suggestions.previous()')
    eq(ed.js('tpw.suggestions.suggestions.get(tpw.suggestions.active).joins'), 1)
    # By the keys: the last entry, chosen with Enter.
    eq(actions(ed), ['Next suggestion', 'Previous suggestion', 'Accept all suggestions', 'Reject all suggestions'])
    ed.press('ArrowUp')
    eq(ed.js('document.activeElement.textContent'), 'Reject all suggestions')
    ed.press('Enter')
    eq(ed.js(BLOCKS), [[0, 0, '', 'one'], [0, 0, '', 'two'], [0, 0, '', 'three']])
    ed.press('Mod+z')
    pick_action(ed, 'acceptAll')
    eq(ed.js(BLOCKS), [[0, 0, '', 'one!'], [0, 0, '', 'twothree']])
    eq(actions(ed), [], 'nothing to act on')
    ed.press('Escape')
    assert ed.js('document.activeElement === tpw.view.root')


@test
def a_letter_typed_in_the_mode_select_changes_at_most_the_mode(ed):
    fresh(ed, 'hello')
    ed.caret('hello', None)
    ed.type(' big')
    before = ed.js(BLOCKS), runs(ed, 'hello')
    # A key in a focused select picks what starts with it, from the closed
    # select too, so none of its choices may answer the suggestions.
    for key in 'arnpsev':
        ed.page.focus('[data-cmd="mode"]')
        ed.press(key)
        eq((ed.js(BLOCKS), runs(ed, 'hello')), before, key)
    eq(ed.js("[...document.querySelectorAll('[data-cmd=mode] option')].map((o) => o.value)"), ['edit', 'suggest', 'view'])


@test
def the_mode_select_looks_like_the_other_controls_wherever_it_is(ed):
    look = """(s) => { const c = getComputedStyle(document.querySelector(s));
      return [c.height, c.borderRadius, c.borderTopColor, c.backgroundColor, c.fontSize, c.fontFamily, c.color]; }"""
    ed.open()
    style = ed.js(look, '[data-cmd="style"]')
    eq(ed.js(look, '.tpw-mode-select')[1:], style[1:])
    eq(ed.js(look, '.tpw-sug-menu-btn')[1:], style[1:])
    ed.page.goto(f'{BASE}/dom-collab.html')
    ed.page.wait_for_selector('.tpw-mode-select')
    eq(ed.js(look, '.tpw-mode-select')[1:], style[1:])


@test
def the_shortcut_toggles_suggesting_and_viewing_locks_the_document(ed):
    fresh(ed, 'hello world', mode='edit')
    ed.press('Mod+Alt+Shift+x')
    eq(ed.js('tpw.view.mode'), 'suggest')
    ed.caret('hello', 5)
    ed.type('!')
    ed.press('Mod+Alt+Shift+x')
    eq(ed.js('tpw.view.mode'), 'edit')
    # Mod+Shift+E stays what it was, centred text.
    ed.press('Mod+Shift+e')
    eq([ed.js('tpw.view.mode'), ed.js("tpw.view.index.leafAt(tpw.view.sel.head).attrs.align")], ['edit', 'center'])
    pick_mode(ed, 'view')
    eq([ed.js('tpw.view.mode'), ed.js('tpw.view.readOnly')], ['view', True])
    ed.type('no')
    eq(ed.texts(), ['hello! world'])
    # The cards stay to read but offer nothing to press, and the menu is the way out.
    eq(cards(ed), [['Alice', 'Add \u201c!\u201d']])
    eq(ed.js("document.querySelectorAll('.tpw-sug-card button').length"), 0)
    eq(ed.js('tpw.suggestions.acceptAll()'), False)
    sel = ed.page.locator('[data-cmd="mode"]')
    eq([sel.is_disabled(), sel.input_value()], [False, 'view'])
    eq(actions(ed), ['Next suggestion', 'Previous suggestion'], 'a reader can still step through them')
    ed.press('Escape')
    eq(ed.js("document.querySelector('#format-toolbar [data-cmd=bold]').disabled"), True)
    pick_mode(ed, 'suggest')
    eq([ed.js('tpw.view.mode'), ed.js('tpw.view.readOnly')], ['suggest', False])
    # A host that locks and unlocks the view gets the mode back that was on.
    ed.js('tpw.view.setReadOnly(true)')
    eq(ed.js('tpw.view.mode'), 'view')
    ed.js('tpw.view.setReadOnly(false)')
    eq([ed.js('tpw.view.mode'), sel.input_value()], ['suggest', 'suggest'])


@test
def enter_and_backspace_at_a_block_start(ed):
    fresh(ed, 'hello world', 'next')
    ed.caret('hello', 5)
    ed.press('Enter')
    eq(ed.js(BLOCKS), [[0, 0, '', 'hello'], [0, 0, 'split', ' world'], [0, 0, '', 'next']])
    eq(ed.js("getComputedStyle(document.querySelector('#editor .tpw-sug-split'), '::before').content"), '"\u00b6" / ""')
    eq(cards(ed), [['Alice', 'New paragraph']])
    # The same author's Backspace takes the Enter back, leaving nothing to resolve.
    ed.press('Backspace')
    eq(ed.js(BLOCKS), [[0, 0, '', 'hello world'], [0, 0, '', 'next']])
    eq(cards(ed), [])
    # Markdown shortcuts stay text in suggest mode.
    ed.caret('next', 0)
    ed.type('- ')
    eq(ed.leaves()[1], [0, '- next', 0])
    eq(runs(ed, '- next'), [['- ', 'ins:1'], ['next']])


@test
def composition_in_suggest_mode_is_a_suggestion(ed):
    fresh(ed, 'hello world', 'next')
    s = cdp(ed)
    ed.caret('hello', 5)
    comp(s, 'ni')
    comp(s, 'nih')
    assert ed.js('!!tpw.view.composing')
    commit(s, '\u65e5\u672c')
    eq(runs(ed, 'hello'), [['hello'], ['\u65e5\u672c', 'ins:1'], [' world']])
    eq(ed.sel()['head'], ed.leaf('hello')['start'] + 7)
    eq(ed.dom_sel()['head'], ed.sel()['head'])
    # Composing over a selection strikes it and adds the word behind it.
    r = ed.leaf('next')
    ed.select(r['start'] + 1, r['start'] + 3)
    comp(s, 'a')
    commit(s, '\u00e4')
    eq(runs(ed, 'n'), [['n'], ['ex', 'del:1'], ['\u00e4', 'ins:1'], ['t']])
    eq(ed.sel()['head'], r['start'] + 4)
    # One undo step for the composed word.
    ed.press('Mod+z')
    eq(runs(ed, 'n'), [['next']])


@test
def a_word_being_composed_when_the_mode_turns_on_becomes_a_suggestion(ed):
    fresh(ed, 'hello world', mode='edit')
    s = cdp(ed)
    ed.caret('hello', 5)
    comp(s, 'ka')
    seq = ed.js('tpw.editor.changeSeq()')
    ed.js("tpw.view.setMode('suggest')")
    eq(ed.js('tpw.editor.changeSeq()'), seq, 'turning the mode on edits nothing')
    assert ed.js('!!tpw.view.composing'), 'and leaves the composition alone'
    commit(s, '\u304b')
    eq(runs(ed, 'hello'), [['hello'], ['\u304b', 'ins:1'], [' world']])
    # Leaving suggest mode commits the word under way as a suggestion first.
    ed.caret('hello', 0)
    comp(s, 'x')
    ed.js("tpw.view.setMode('edit')")
    eq(runs(ed, 'x'), [['x', 'ins:1'], ['hello'], ['\u304b', 'ins:1'], [' world']])


@test
def a_cell_selection_and_an_open_table_menu_stay_tracked_when_the_mode_turns_on(ed):
    ed.open()
    ed.js("tpw.view.setMode('edit')")
    cells = ed.js("tpw.view.leaves.filter((r) => r.depth > 0).map((r) => [r.start, r.text])")
    first, second = cells[0], cells[1]
    ed.js("(a) => { tpw.view.focus(); tpw.view.cells.select(a[0], a[1]); }", [first[0], second[0]])
    assert ed.js('tpw.view.cells.active'), 'two cells are selected'
    seq = ed.js('tpw.editor.changeSeq()')
    ed.js("tpw.view.setMode('suggest')")
    eq(ed.js('tpw.editor.changeSeq()'), seq)
    assert ed.js('tpw.view.cells.active'), 'the cells stay selected'
    ed.press('Delete')
    eq(ed.js("tpw.view.leaves.filter((r) => r.depth > 0).slice(0, 2).map((r) => r.text)"), [first[1], second[1]], 'the text is struck, not gone')
    eq([runs(ed, first[1]), runs(ed, second[1])], [[[first[1], 'del:1']], [[second[1], 'del:1']]])
    ed.js('tpw.suggestions.rejectAll()')
    # The table menu, opened in edit mode and used after the mode turned on.
    ed.js("tpw.view.setMode('edit')")
    ed.js("(p) => { tpw.view.focus(); tpw.view.setCaret(p); }", first[0])
    ed.page.click('#editor td', button='right')
    ed.page.wait_for_selector('.tpw-table-menu:not([hidden])')
    blocks = ed.js('tpw.editor.blockCount()')
    ed.js("tpw.view.setMode('suggest')")
    eq(ed.js('tpw.editor.blockCount()'), blocks)
    ed.page.click('.tpw-table-menu >> text=Insert paragraph below')
    made = ed.js("(() => { const r = tpw.view.index.leafAt(tpw.view.sel.head); return [r.text, r.depth, ['ins', 'del', 'split', 'join'].filter((op) => r.attrs[op]).join()]; })()")
    eq(made, ['', 0, 'split'])
    eq(cards(ed), [['Alice', 'New paragraph']])
    ed.js('tpw.suggestions.rejectAll()')
    eq(ed.js('tpw.editor.blockCount()'), blocks)
    assert ed.js('tpw.editor.tablesValid()')


@test
def replacing_a_new_link_and_corrected_quotes_are_suggestions(ed):
    fresh(ed, 'one alpha two alpha', 'last line')
    ed.press('Mod+f')
    ed.page.fill('.tpw-find-input', 'alpha')
    ed.page.click('.tpw-find-toggle')
    ed.page.fill('.tpw-find-replace', 'beta')
    ed.page.click('.tpw-find-replace-one')
    eq(runs(ed, 'one'), [['one '], ['alpha', 'del:1'], ['beta', 'ins:1'], [' two alpha']])
    # The word just struck is not found again.
    eq(ed.page.inner_text('.tpw-find-count'), '1 of 1')
    ed.page.click('.tpw-find-replace-all')
    eq(runs(ed, 'one'), [['one '], ['alpha', 'del:1'], ['beta', 'ins:1'], [' two '], ['alpha', 'del:1'], ['beta', 'ins:1']])
    ed.press('Escape')

    ed.caret('last', 5)
    ed.press('Mod+k')
    ed.page.fill('.tpw-link-text', 'site ')
    ed.page.fill('.tpw-link-url', 'https://a.test')
    ed.page.press('.tpw-link-url', 'Enter')
    eq(runs(ed, 'last'), [['last '], ['site ', 'ins:1'], ['line']])

    ed.caret('last', 0)
    ed.type('"so" --')
    eq(runs(ed, '\u201cso')[0], ['\u201cso\u201d \u2013', 'ins:1'])
    ed.press('Backspace')
    eq(runs(ed, '\u201cso')[0], ['\u201cso\u201d --', 'ins:1'])
    ed.js('tpw.suggestions.rejectAll()')
    eq(ed.texts(), ['one alpha two alpha', 'last line'])


@test
def a_host_edit_is_applied_directly_and_survives_a_reject(ed):
    fresh(ed, 'hello world')
    ed.caret('hello', 5)
    ed.type('!')
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(1, 1, 'HOST ', 9, Date.now(), 0))" if ed.backend == 'wasm'
          else "tpw.view.applyUntracked((e) => e.applyEdit(0, 0, 'HOST ', 9, Date.now(), 0))")
    eq(runs(ed, 'HOST'), [['HOST hello'], ['!', 'ins:1'], [' world']])
    ed.js('tpw.suggestions.rejectAll()')
    eq(ed.texts(), ['HOST hello world'])


@test
def suggestions_survive_a_snapshot_round_trip(ed):
    fresh(ed, 'hello world', 'second', 'third')
    r = ed.leaf('hello')
    ed.select(r['start'] + 6, r['start'] + 11)
    ed.type('you')
    ed.caret('second', 0)
    ed.press('Backspace')
    ed.caret('third', 5)
    ed.press('Enter')
    before = ed.js(BLOCKS)
    marks = runs(ed, 'hello')
    ed.js("""(() => {
      const json = tpw.editor.toJSON();
      const copy = new tpw.editor.constructor();
      copy.fromJSON(json);
      tpw.copy = copy;
      tpw.editor.fromJSON(json);
      tpw.view.refresh();
    })()""")
    eq(ed.js(BLOCKS), before)
    eq(runs(ed, 'hello'), marks)
    eq(ed.js('tpw.copy.docHash() === tpw.editor.docHash()'), True)
    eq(cards(ed), [['Alice', 'Replace \u201cworld\u201d with \u201cyou\u201d'], ['Alice', 'Merge paragraphs'], ['Alice', 'New paragraph']])


@test
def tables_and_images_are_suggested_as_blocks(ed):
    fresh(ed, 'above', 'below')
    ed.caret('above', 5)
    ed.js('tpw.view.insertTable(2, 2)')
    eq(ed.js("document.querySelector('#editor table').classList.contains('tpw-sug-ins')"), True)
    eq(cards(ed), [['Alice', 'Add table']])
    ed.type('in a cell')
    eq(len(cards(ed)), 1, 'what is typed into the suggested table belongs to no second suggestion')
    ed.js('tpw.suggestions.rejectAll()')
    eq(ed.js(BLOCKS), [[0, 0, '', 'above'], [0, 0, '', 'below']])
    # A table already there, struck with the text around it.
    ed.js("tpw.view.setMode('edit')")
    ed.caret('above', 5)
    ed.js('tpw.view.insertTable(1, 2)')
    ed.js("tpw.view.setMode('suggest')")
    a, b = ed.leaf('above'), ed.leaf('below')
    ed.select(a['start'] + 2, b['start'] + 3)
    ed.press('Backspace')
    eq(ed.js("document.querySelector('#editor table').classList.contains('tpw-sug-del')"), True)
    eq(cards(ed), [['Alice', 'Remove table\nDelete \u201cove bel\u201d']])
    ed.js('tpw.suggestions.acceptAll()')
    eq(ed.texts(), ['abow'])
    assert ed.js('tpw.editor.tablesValid()')


@test
def lists_in_table_cells_and_merged_cells_keep_their_shape(ed):
    ed.open()
    ed.js("tpw.view.setMode('edit')")
    cell = ed.js("tpw.view.leaves.find((r) => r.depth > 0).start")
    ed.select(cell, cell)
    ed.js('tpw.formatBar.buttons["list-bullet"].click()')
    kind = ed.js("tpw.view.index.leafAt(%d).kind" % cell)
    ed.js("tpw.view.setMode('suggest')")
    ed.js("(p) => { const r = tpw.view.index.leafAt(p); tpw.view.setCaret(r.start + r.len); }", cell)
    ed.type(' more')
    ed.press('Enter')
    ed.type('item')
    item = ed.js("(() => { const r = tpw.view.index.leafAt(tpw.view.sel.head); return [r.kind, r.text, r.depth > 0, ['ins', 'del', 'split', 'join'].filter((op) => r.attrs[op]).join()]; })()")
    if ed.backend == 'wasm':
        eq(item, [9, 'item', True, 'split'])
        eq(ed.js("document.querySelectorAll('#editor td li').length"), 2, 'both are list items in the cell')
    before = ed.js('tpw.editor.tablesValid()')
    ed.js('tpw.suggestions.rejectAll()')
    eq([before, ed.js('tpw.editor.tablesValid()')], [True, True])
    eq(ed.js("tpw.view.index.leafAt(%d).kind" % cell), kind)
    eq(cards(ed), [])


@test
def a_peer_who_types_on_in_a_suggestion_does_not_scroll_back_to_its_card(ed):
    ed.open()
    ed.js("(() => { const v = tpw.view, at = tpw.editor.len(); v.applyUntracked((e) => e.applyEdit(at, at, '\\nmore'.repeat(120), 2, 0, -1)); v.setMode('suggest'); v.focus(); v.setCaret(3); })()")
    ed.type('new')
    ed.page.wait_for_selector('.tpw-sug-card')
    ed.js("document.querySelector('.tpw-sug-accept').focus()")
    ed.js("tpw.view.scroller.scrollTop = 1200")
    ed.page.wait_for_timeout(100)
    ed.js("tpw.view.applyUntracked((e) => e.applyEdit(4, 4, 'AB', 2, 0, -1))")
    ed.page.wait_for_function("document.querySelector('.tpw-sug-what').textContent.includes('nABew')")
    eq(ed.js("[tpw.view.scroller.scrollTop, document.activeElement.className]"), [1200, 'tpw-sug-accept'])


@test
def suggestion_cards_keep_clear_of_comment_cards(ed):
    fresh(ed, 'hello world', 'second')
    r = ed.leaf('hello')
    ed.js("(a) => tpw.comments.addComment('a note', a, a + 5)", r['start'])
    ed.caret('hello', 11)
    ed.type('!')
    eq(runs(ed, 'hello'), [['hello world'], ['!', 'ins:1']])
    boxes = ed.js("""(() => {
      tpw.comments.refresh();
      tpw.suggestions.refresh();
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const c = box('.tpw-comment-card'), g = box('.tpw-sug-card');
      return { comment: [c.top, c.bottom], card: [g.top, g.bottom], sameColumn: Math.abs(c.left - g.left) < 2 };
    })()""")
    assert boxes['sameColumn'], boxes
    assert boxes['card'][0] >= boxes['comment'][1] or boxes['card'][1] <= boxes['comment'][0], boxes
    # The comment's own mark was no suggestion.
    eq(ed.js('tpw.suggestions.count()'), 1)


COPY = """() => {
  const dt = new DataTransfer();
  document.getElementById('editor').dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
  return { html: dt.getData('text/html'), text: dt.getData('text/plain') };
}"""


@test
def suggestion_and_comment_cards_stand_in_the_order_of_their_text(ed):
    fresh(ed, *[f'line {i} some words here' for i in range(8)])
    for i in range(8):
        r = ed.leaf(f'line {i} ')
        if i % 2 == 0:
            ed.js("(a) => tpw.comments.addComment('note', a, a + 4)", r['start'])
        ed.caret(f'line {i} ', None)
        ed.type(f' add{i}')
    column = """() => {
      const text = (r) => r.y + r.height / 2;
      const of = (sel, at) => [...document.querySelectorAll(sel)].filter((c) => c.offsetWidth)
        .map((c) => { const r = c.getBoundingClientRect(); return { y: r.top, h: r.height, text: at(c), active: c.classList.contains('tpw-active') }; });
      const cards = [
        ...of('.tpw-comment-card', (c) => text(document.querySelector(`#editor .tpw-comment[data-comment="${c.dataset.thread}"]`).getBoundingClientRect())),
        ...of('.tpw-sug-card', (c) => text(document.querySelector(`#editor [data-sug="${c.dataset.sug}"]`).getBoundingClientRect())),
      ];
      return cards.sort((a, b) => a.y - b.y);
    }"""
    ed.js("tpw.view.setCaret(tpw.view.index.firstLeaf().start + 6)")
    ed.js('tpw.comments.setActive(null); tpw.suggestions.setActive(null)')
    ed.page.wait_for_timeout(200)
    got = ed.js(column)
    eq(len(got), 12)
    assert all(a['y'] + a['h'] <= b['y'] for a, b in zip(got, got[1:])), got
    assert all(a['text'] <= b['text'] + 1 for a, b in zip(got, got[1:])), got
    # The one the caret is in is by its text, whatever is above it.
    for line in ('line 5', 'line 7', 'line 2'):
        ed.caret(line, None)
        ed.page.wait_for_timeout(200)
        got = ed.js(column)
        assert all(a['y'] + a['h'] <= b['y'] for a, b in zip(got, got[1:])), got
        [card] = [c for c in got if c['active']]
        assert -20 <= card['y'] - card['text'] <= 400, (line, card)
        assert card['y'] + card['h'] <= 900, (line, card)


@test
def exports_say_what_is_suggested_and_a_copy_does_not(ed):
    fresh(ed, 'hello world', 'second', 'third')
    r = ed.leaf('hello')
    ed.select(r['start'] + 6, r['start'] + 11)
    ed.type('you')
    ed.caret('third', 0)
    ed.press('Backspace')
    html = ed.js('tpwExport.toHtml()')
    assert '<del data-tpw-sug=' in html and '>world</del>' in html, html
    assert '<ins data-tpw-sug=' in html and '>you</ins>' in html, html
    assert 'data-tpw-block="join"' in html, html
    eq(ed.js('tpwExport.toMarkdown()').strip(), 'hello world\n\nsecond\n\nthird')
    xml = ed.js("tpwExport.toDocx().then((zip) => new TextDecoder().decode(zip))")
    assert '<w:delText xml:space="preserve">world</w:delText>' in xml and '<w:ins w:id=' in xml and 'w:author="Alice"' in xml, xml[:400]
    # Opening the exported file brings the suggestions back, and replaces the
    # document for good even in suggest mode.
    ed.js("(html) => tpwExport.importFile(new File([html], 'doc.html', { type: 'text/html' }), { replace: true })", html)
    eq(runs(ed, 'hello'), [['hello '], ['world', 'del:1'], ['you', 'ins:1']])
    eq(cards(ed), [['Alice', 'Replace \u201cworld\u201d with \u201cyou\u201d'], ['Alice', 'Merge paragraphs']])
    eq(ed.texts(), ['hello worldyou', 'second', 'third'])
    ed.js('tpw.view.selectAll()')
    copied = ed.js(COPY)
    assert '<ins' not in copied['html'] and '<del' not in copied['html'] and 'data-tpw-sug' not in copied['html'], copied['html']
    eq(copied['text'], 'hello you\nsecond\nthird', 'what is suggested to go is not in the copy')
    r = ed.leaf('hello')
    ed.select(r['start'] + 6, r['start'] + 11)
    eq(ed.js(COPY)['text'], 'world', 'unless it is all there is to copy')


@test
def the_word_count_leaves_struck_text_out(ed):
    fresh(ed, 'one two three four', mode='edit')
    # The text was loaded behind the view's back, which no counter hears of.
    ed.js('tpw.wordCount.updateDoc()')
    ed.page.wait_for_function("document.getElementById('wordcount').dataset.words === '4'")
    ed.js("tpw.view.setMode('suggest')")
    r = ed.leaf('one')
    ed.select(r['start'] + 4, r['start'] + 14)
    ed.press('Delete')
    ed.page.wait_for_function("document.getElementById('wordcount').dataset.words === '2'")
    ed.type('2 3 4 5 ')
    ed.page.wait_for_function("document.getElementById('wordcount').dataset.words === '6'")
    # A selection counts what is not struck in it.
    ed.js('tpw.view.selectAll()')
    ed.page.wait_for_function("document.getElementById('wordcount').dataset.selWords === '6'")
    ed.js('tpw.suggestions.rejectAll()')
    ed.page.wait_for_function("document.getElementById('wordcount').dataset.words === '4'")


@test
def a_suggestion_far_outside_the_window_of_a_long_document(ed):
    ed.open()
    ed.js("""(() => {
      const text = Array.from({ length: 3000 }, (_, i) => 'paragraph number ' + i).join('\\n');
      tpw.editor.load(text, 0);
      tpw.view.refresh();
      tpw.view.setMode('suggest');
      tpw.view.focus();
    })()""")
    assert ed.js("document.querySelectorAll('#editor > .tpw-spacer').length") >= 1, 'the document is virtualized'
    ed.page.wait_for_function('tpw.suggestions.ready', timeout=20000)
    # Someone else's suggestions, far below what is drawn: struck text, and a merge on a block of its own.
    far = ed.js("""(() => {
      const e = tpw.editor, ix = tpw.view.index;
      const a = ix.rowAt(2500), b = ix.rowAt(2800);
      tpw.view.applyUntracked(() => {
        e.setMarkAttr(a.start + 10, a.start + 16, 'del', 'far1:2:' + Date.now().toString(36), 2, Date.now());
        e.setBlockAttr(b.start, b.start, 'join', 'far2:2:' + Date.now().toString(36), 2, Date.now());
      });
      return [a.start, b.start];
    })()""")
    ed.page.wait_for_function('tpw.suggestions.ready && tpw.suggestions.count() === 2', timeout=20000)
    eq(ed.js('!!tpw.view.posToDom(%d)' % far[0]), False, 'nothing of it is drawn')
    ed.js('tpw.suggestions.next()')
    eq(ed.sel(), {'anchor': far[0] + 10, 'head': far[0] + 16})
    ed.page.wait_for_function("document.querySelector('#editor del.tpw-sug-del') !== null")
    eq(cards(ed), [['Bob', 'Delete \u201cnumber\u201d']])
    ed.js('tpw.suggestions.next()')
    ed.page.wait_for_function("document.querySelector('#editor .tpw-sug-join') !== null")
    assert ['Bob', 'Merge paragraphs'] in cards(ed)
    # Typing here, far from them, leaves both where they are.
    # In one call: the window may still be moving to the card.
    ed.js('tpw.view.setCaret(tpw.view.leaves[2].start + 3)')
    ed.type('xy')
    eq(ed.js('tpw.suggestions.count()'), 3)
    # Everything is resolved from wherever the window is.
    ed.js('tpw.view.setCaret(tpw.view.index.firstLeaf().start)')
    ed.page.wait_for_function("document.querySelector('#editor .tpw-sug-join') === null")
    ed.js('tpw.suggestions.acceptAll()')
    eq(ed.js('tpw.suggestions.count()'), 0)
    eq(ed.js('tpw.editor.blockCount()'), 2999)
    eq(ed.js('tpw.view.index.rowAt(2500).text'), 'paragraph  2500')
    eq(ed.js('tpw.view.index.rowAt(2799).text'), 'paragraph number 2799paragraph number 2800')


@test
def a_peer_sees_a_suggestion_and_accepts_it(ed):
    page = open_collab(ed.page, ed.backend)
    row = page.evaluate("""() => {
      const c = tpwc.clients.get('alice');
      c.view.setMode('suggest');
      const r = c.view.leaves.find((x) => x.len > 12 && x.depth === 0 && !x.atom);
      c.view.focus();
      c.view.setSelection(r.start + 2, r.start + 6);
      return { start: r.start, text: r.text };
    }""")
    page.keyboard.type('NEW')
    wait_converged(page)
    seen = page.evaluate("""() => {
      const c = tpwc.clients.get('bob');
      c.suggestions.refresh();
      const el = c.view.root.querySelector('ins.tpw-sug-ins');
      return { ins: el && el.textContent, del: c.view.root.querySelector('del.tpw-sug-del')?.textContent, n: c.suggestions.count(),
        mode: c.view.mode, who: [...c.suggestions.suggestions.values()].map((s) => s.author) };
    }""")
    eq([seen['ins'], seen['del'], seen['n'], seen['mode']], ['NEW', row['text'][2:6], 1, 'edit'])
    eq(seen['who'], [page.evaluate("tpwc.clients.get('alice').author")])
    # The peer types beside it at the same moment as it accepts.
    page.evaluate("""() => {
      const b = tpwc.clients.get('bob');
      b.suggestions.acceptAll();
    }""")
    wait_converged(page)
    eq(page.evaluate("[...tpwc.clients.values()].map((c) => (c.suggestions.refresh(), c.suggestions.count()))")[:2], [0, 0])
    want = row['text'][:2] + 'NEW' + row['text'][6:]
    eq(page.evaluate("(p) => tpwc.clients.get('alice').view.index.leafAt(p).text", row['start']), want)
    # The accept was the peer's one undo step. The mock sends a peer the text
    # an undo puts back without its marks, whatever the marks are.
    if ed.backend == 'mock':
        return
    page.evaluate("tpwc.clients.get('bob').view.undo()")
    wait_converged(page)
    eq(page.evaluate("tpwc.clients.get('alice').suggestions.ready && tpwc.clients.get('alice').suggestions.count()"), 1)


@test(backends=['wasm'])
def accept_all_beside_a_peers_reject_settles_on_one_answer_each(ed):
    page = open_collab(ed.page, ed.backend)
    page.evaluate("""() => {
      const { view } = tpwc.clients.get('alice');
      view.setMode('suggest');
      window.were = view.leaves.filter((x) => x.len > 12 && x.depth === 0 && !x.atom).slice(0, 2).map((r) => r.text);
    }""")
    for k in [0, 1]:
        page.evaluate("""(k) => {
          const { view } = tpwc.clients.get('alice');
          const r = view.leaves.find((x) => x.text === were[k]);
          view.focus();
          view.setSelection(r.start, r.start + 4);
        }""", k)
        page.keyboard.type('NEW')
    wait_converged(page)
    page.evaluate("""() => {
      const [a, b] = ['alice', 'bob'].map((id) => tpwc.clients.get(id));
      tpwc.hub.setLatency('bob', 400);
      for (const c of [a, b]) c.suggestions.refresh();
      b.suggestions.acceptAll();
      a.suggestions.reject([...a.suggestions.suggestions.keys()][1]);
    }""")
    wait_converged(page)
    eq(page.evaluate("[...tpwc.clients.values()].map((c) => (c.suggestions.refresh(), c.suggestions.count()))")[:2], [0, 0])
    first, second = page.evaluate('were')
    texts = page.evaluate("tpwc.clients.get('bob').view.leaves.map((r) => r.text)")
    assert 'NEW' + first[4:] in texts, texts[:8]
    assert second in texts, texts[:8]


def by(ed, author, prefix, off, n, key):
    """`author` suggests adding or striking `n` units of a line."""
    at = ed.leaf(prefix)['start'] + off
    ed.js("""(a) => {
      tpw.editor.setMarkAttr(a.at, a.at + a.n, a.key, `s${a.key}:${a.author}:a`, a.author, Date.now());
      tpw.view.refresh();
    }""", {'at': at, 'n': n, 'key': key, 'author': author})


@test
def text_another_author_suggested_is_mine_where_i_drag_it(ed):
    fresh(ed, 'hello big old world', 'next paragraph')
    me = ed.js('tpw.view.authorId()')
    other = me + 1
    by(ed, other, 'hello', 6, 4, 'ins')
    by(ed, other, 'hello', 10, 4, 'del')
    before = runs(ed, 'hello')
    eq(before, [['hello ', ], ['big ', f'ins:{other}'], ['old ', f'del:{other}'], ['world']])
    r = ed.leaf('hello')
    ed.select(r['start'] + 6, r['start'] + r['len'])
    # The first card makes the page narrower.
    eq(len(cards(ed)), 2)
    drag(ed, text_point(ed, 'hello', 16), text_point(ed, 'next', 5))
    # What was struck stays behind: it is no text any more to who moves it.
    eq(runs(ed, 'next'), [['next '], ['big world', f'ins:{me}'], ['paragraph']])
    eq(runs(ed, 'hello')[1:3], [['big ', f'ins:{other}', f'del:{me}'], ['old ', f'del:{other}']])
    ed.js("""(me) => {
      tpw.suggestions.refresh();
      for (const s of tpw.suggestions.list()) if (s.author === me) tpw.suggestions.reject(s.id);
    }""", me)
    eq(runs(ed, 'next'), [['next paragraph']])
    eq(runs(ed, 'hello'), before)


@test
def text_i_drag_while_suggesting_is_moved_in_a_word_file(ed):
    word = """async () => {
      const io = await import('/src/export/doc-io.js');
      const { irToDocx } = await import('/src/export/docx.js');
      const { docxToIR } = await import('/src/export/docx-import.js');
      const ir = io.documentIR(tpw.view.index, { suggestions: 'keep' });
      const file = irToDocx(ir);
      const back = await docxToIR(file);
      const said = (blocks) => blocks.map((b) => [b.inlines.map((r) => [r.text, Object.keys(r.attrs ?? {})]), Object.keys(b.sug ?? {})]);
      return { moved: new TextDecoder().decode(file).match(/<w:move(From|To)[ >]/g)?.length ?? 0, was: said(ir), is: said(back.ir) };
    }"""
    lines = ['one', 'two moves', 'three', 'four']
    for source, target, n in ((('two', 4, 'two', 9), ('four', 2), 2), (('two', 0, 'three', 0), ('four', 0), 4), (('two', 4, 'three', 3), ('four', 2), 6)):
        fresh(ed, *lines)
        a, from_, b, to = source
        ed.select(ed.leaf(a)['start'] + from_, ed.leaf(b)['start'] + to)
        drag(ed, text_point(ed, a, from_ + 2), text_point(ed, *target))
        got = ed.js(word)
        eq(got['moved'], n, source)
        eq(got['is'], got['was'], source)


if __name__ == '__main__':
    run()
