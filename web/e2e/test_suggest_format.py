"""Formatting in suggest mode: the new look at once, a mark that says it is a
suggestion, one card in words for all that was done to one range, and what
accepting and rejecting leave."""
from harness import test, eq, run
from test_collab import open_collab, wait_converged
from test_images import drag, image, pick as pick_image, resize, text_point
from test_suggest import cards, fresh

# [text, marks, valued marks but those of a suggestion] of each stretch.
LOOK = """(prefix) => {
  const r = tpw.view.index.leavesIn(0, tpw.editor.len()).find((x) => x.text.startsWith(prefix));
  const out = [];
  let pos = 0;
  for (const [len, , marks, attrs] of r.spans) {
    const text = r.text.slice(pos, pos + len);
    pos += len;
    const own = Object.fromEntries(Object.entries(attrs ?? {}).filter(([k]) => !k.startsWith('was-')));
    const last = out[out.length - 1];
    if (!text) continue;
    if (last && last[1] === marks && JSON.stringify(last[2]) === JSON.stringify(own)) last[0] += text;
    else out.push([text, marks, own]);
  }
  return out;
}"""


def look(ed, prefix):
    return ed.js(LOOK, prefix)


def pick(ed, prefix, a, b):
    r = ed.leaf(prefix)
    ed.select(r['start'] + a, r['start'] + b)


def card(ed, what, answer):
    ed.page.click(f'.tpw-sug-card:has-text("{what}") .tpw-sug-{answer}')


@test
def bold_and_italic_over_a_word_make_one_card(ed):
    fresh(ed, 'hello big world', 'second')
    pick(ed, 'hello', 6, 9)
    ed.press('Mod+b')
    eq(look(ed, 'hello'), [['hello ', 0, {}], ['big', 1, {}], [' world', 0, {}]])
    eq(cards(ed), [['Alice', 'Format: bold']])
    ed.press('Mod+i')
    eq(cards(ed), [['Alice', 'Format: bold, italic']])
    # The word is marked in the text, and its look is the new one.
    eq(ed.js("""(() => {
      const el = document.querySelector('#editor span.tpw-sug-format');
      const cs = getComputedStyle(el);
      return [el.textContent, cs.borderBottomStyle, getComputedStyle(el.firstElementChild).fontWeight, document.querySelectorAll('#editor .tpw-sug-format').length];
    })()"""), ['big', 'dotted', '700', 1])
    # The selection is where it was, in the model and on screen.
    r = ed.leaf('hello')
    eq(ed.dom_sel(), {'anchor': r['start'] + 6, 'head': r['start'] + 9})
    ed.press('Mod+b')
    eq(cards(ed), [['Alice', 'Format: italic']])
    ed.press('Mod+i')
    eq(cards(ed), [])
    eq(look(ed, 'hello'), [['hello big world', 0, {}]])
    ed.press('Mod+z')
    eq(cards(ed), [['Alice', 'Format: italic']])
    # Typing at the end of it goes on in italics, as a suggestion of its own.
    ed.caret('hello', 9)
    ed.type('ger')
    eq(look(ed, 'hello')[1], ['big', 2, {}])
    eq(cards(ed), [['Alice', 'Format: italic'], ['Alice', 'Add \u201cger\u201d']])
    card(ed, 'Format', 'reject')
    eq(cards(ed), [['Alice', 'Add \u201cger\u201d']])
    assert all(marks == 0 for _, marks, _ in look(ed, 'hello')), look(ed, 'hello')


@test
def the_toolbar_colours_and_restyles_mixed_paragraphs_and_reject_puts_them_back(ed):
    fresh(ed, 'one two', 'three', 'four')
    ed.js("""() => {
      const e = tpw.editor, [a, b] = tpw.view.leaves;
      tpw.view.applyUntracked(() => {
        e.toggleMark(a.start + 4, a.start + 7, 1, true, 1, 0);
        e.setMarkAttr(b.start, b.start + 5, 'color', '#1155cc', 1, 0);
        e.setBlockKind(b.start, b.start, 9, 1, 0);
        e.setBlockAttr(b.start, b.start, 'align', 'right', 1, 0);
      });
      tpw.view.refresh();
    }""")
    state = "() => JSON.stringify(tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => [b.kind, b.attrs, b.spans.map((s) => s.slice(2))]))"
    before = ed.js(state)
    a, b = ed.leaf('one'), ed.leaf('three')
    ed.select(a['start'], b['start'] + b['len'])
    ed.press('Mod+b')
    ed.press('Mod+Alt+1')
    ed.press('Mod+Shift+e')
    eq(cards(ed), [['Alice', 'Format: heading 1, centered, bold']])
    eq(ed.js("[...document.querySelectorAll('#editor > *')].map((el) => [el.tagName, el.classList.contains('tpw-sug-format'), el.style.textAlign])"),
       [['H1', True, 'center'], ['H1', True, 'center'], ['P', False, '']])
    card(ed, 'Format', 'reject')
    eq(ed.js(state), before)
    ed.press('Mod+z')
    eq(cards(ed), [['Alice', 'Format: heading 1, centered, bold']])
    card(ed, 'Format', 'accept')
    eq(cards(ed), [])
    eq(ed.js("[...document.querySelectorAll('#editor > *')].map((el) => [el.tagName, el.className.includes('tpw-sug')])"), [['H1', False], ['H1', False], ['P', False]])
    assert 'was-' not in ed.js(state), ed.js(state)


@test
def list_keys_suggest_the_list_and_backspace_suggests_leaving_it(ed):
    fresh(ed, 'milk', 'eggs', 'end')
    a, b = ed.leaf('milk'), ed.leaf('eggs')
    ed.select(a['start'], b['start'] + b['len'])
    ed.press('Mod+Shift+8')
    ed.press('Tab')
    eq(cards(ed), [['Alice', 'Format: bulleted list, more indent']])
    # The change bar stands clear of the bullet.
    assert ed.js("""(() => {
      const li = document.querySelector('#editor li.tpw-sug-format');
      const bar = getComputedStyle(li, '::after');
      return li.getBoundingClientRect().left + parseFloat(bar.left) + parseFloat(bar.width) < li.parentElement.getBoundingClientRect().left;
    })()""")
    ed.js('tpw.suggestions.acceptAll()')
    ed.caret('eggs', 0)
    ed.press('Backspace')
    ed.press('Backspace')
    eq(cards(ed), [['Alice', 'Format: normal text, less indent']])
    ed.js('tpw.suggestions.rejectAll()')
    eq(ed.js("tpw.editor.blocks(0, 3).map((b) => [b.kind, b.attrs?.indent ?? null])"), [[9, '1'], [9, '1'], [0, None]])


@test
def selected_cells_reformatted_make_one_card(ed):
    fresh(ed, 'above', '')
    ed.js("""() => {
      const at = tpw.view.leaves[1].start;
      tpw.view.applyUntracked(() => tpw.editor.insertTable(at, 2, 2, 1, 0));
      tpw.view.refresh();
      for (const [i, text] of ['a1', 'a2', 'b1', 'b2'].entries()) {
        const cells = tpw.view.index.leavesIn(0, tpw.editor.len()).filter((r) => r.depth > 0);
        tpw.view.applyUntracked(() => tpw.editor.applyEdit(cells[i].start, cells[i].start, text, 1, 0));
        tpw.view.refresh();
      }
    }""")
    ed.js("""() => {
      const cells = tpw.view.index.leavesIn(0, tpw.editor.len()).filter((r) => r.depth > 0);
      tpw.view.cells.select(cells[0].start, cells[3].start);
    }""")
    ed.press('Mod+b')
    ed.press('Mod+Shift+e')
    eq(cards(ed), [['Alice', 'Format: centered, bold']])
    eq(ed.js("document.querySelectorAll('#editor td .tpw-sug-format strong').length"), 4)
    card(ed, 'Format', 'reject')
    eq(ed.js("document.querySelectorAll('#editor td strong, #editor .tpw-sug-format').length"), 0)


@test(backends=['wasm'])
def a_peer_sees_a_suggested_format_and_rejects_it(ed):
    page = open_collab(ed.page, ed.backend)
    row = page.evaluate("""() => {
      const c = tpwc.clients.get('alice');
      c.view.setMode('suggest');
      const r = c.view.leaves.find((x) => x.len > 12 && x.depth === 0 && !x.atom);
      c.view.focus();
      c.view.setSelection(r.start, r.start + r.len);
      return { start: r.start, kind: r.kind, spans: r.spans.map((s) => s.slice(2)) };
    }""")
    ed.press('Mod+u')
    ed.press('Mod+Alt+2')
    wait_converged(page)
    seen = page.evaluate("""() => {
      const c = tpwc.clients.get('bob');
      // The card lies over a page this narrow, so it waits for Bob's caret.
      const early = c.ui.section.querySelectorAll('.tpw-sug-card').length;
      const h = c.view.leaves.find((x) => x.len > 12 && x.depth === 0 && !x.atom);
      c.view.setCaret(h.start + 3);
      c.suggestions.refresh();
      return [early, c.view.root.querySelectorAll('h2.tpw-sug-format').length, c.suggestions.count(),
        [...c.view.doc.querySelectorAll('.tpw-sug-what')].map((el) => el.textContent).filter((x) => x.startsWith('Format'))[0]];
    }""")
    eq(seen, [0, 1, 1, 'Format: heading 2, underlined'])
    page.evaluate("tpwc.clients.get('bob').suggestions.rejectAll()")
    wait_converged(page)
    eq(page.evaluate("[...tpwc.clients.values()].map((c) => (c.suggestions.refresh(), c.suggestions.count()))")[:2], [0, 0])
    got = page.evaluate("(p) => { const r = tpwc.clients.get('alice').view.index.leafAt(p); return { start: r.start, kind: r.kind, spans: r.spans.map((s) => s.slice(2)) }; }", row['start'])
    eq(got, row)


@test
def the_size_and_alt_text_of_an_image_make_one_card(ed):
    fresh(ed, 'one', image('pic'), 'two')
    ed.page.wait_for_function("[...document.querySelectorAll('#editor img')].every((i) => i.complete)")
    pick_image(ed)
    resize(ed, -100)
    eq(cards(ed), [['Alice', 'Format: image 300 px wide']])
    ed.page.fill('.tpw-image-alt', 'a cat')
    ed.press('Enter')
    eq(ed.texts()[1], image('a cat', width=300))
    eq(cards(ed), [['Alice', 'Format: image 300 px wide, alternative text \u201ca cat\u201d']])
    # Still selected, with a bar beside it that says something is suggested.
    eq(ed.js("""[document.querySelectorAll('#editor img.tpw-atom-selected').length,
      document.querySelectorAll('#editor .tpw-atom-block.tpw-sug-format').length]"""), [1, 1])
    card(ed, 'image', 'reject')
    eq([ed.texts(), cards(ed)], [['one', image('pic'), 'two'], []])
    ed.press('Mod+z')
    eq(ed.texts()[1], image('a cat', width=300))
    card(ed, 'image', 'accept')
    eq([ed.texts()[1], cards(ed)], [image('a cat', width=300), []])


@test
def dragged_words_are_new_in_the_format_they_have(ed):
    fresh(ed, 'hello big world', 'second')
    pick(ed, 'hello', 6, 9)
    ed.press('Mod+b')
    # The first card moves the text to the left, a frame after the key.
    ed.page.wait_for_selector('.tpw-sug-card')
    drag(ed, text_point(ed, 'hello', 7), text_point(ed, 'second', 6))
    eq([r[:2] for r in look(ed, 'second')], [['second', 0], ['big', 1]])
    # Only the words that stand where they stood can get their old format back.
    eq(ed.js("""tpw.view.index.leavesIn(0, tpw.editor.len()).map((r) => r.spans.filter((s) => s[3]?.['was-bold']).length)"""), [1, 0])
    for _ in range(3):
        ed.page.click('.tpw-sug-card .tpw-sug-reject')
    eq([look(ed, 'hello'), look(ed, 'second'), cards(ed)], [[['hello big world', 0, {}]], [['second', 0, {}]], []])


if __name__ == '__main__':
    run()
