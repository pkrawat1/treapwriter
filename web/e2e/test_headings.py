"""Links to headings and the table of contents: made, followed, kept when the
heading changes, moved, copied, undone, suggested and printed."""
import re

from harness import test, eq, run, FIREFOX
from pdf import page_links, page_texts
from test_breaks import doc, choose
from test_collab import open_collab, place, wait_converged
from test_images import drag, middle

TOC = '![Table of contents](tpw:toc)'
STORY = [
    'intro words', [1, 'First chapter'], 'one', [2, 'A part of it'], 'two',
    [1, 'Second chapter'], 'three',
]


def chosen(ed):
    """The words of the block with the caret, and how far into it that is."""
    return ed.js("""(() => {
      const { anchor, head } = tpw.view.getSelection();
      const r = tpw.view.index.leafAt(head);
      return [r.text, anchor - r.start, head - r.start];
    })()""")


def names(ed):
    """The names of each block that has any."""
    return ed.js("""(() => Object.fromEntries(tpw.editor.blocks(0, tpw.editor.blockCount()).map((b) => [
      b.text, Object.keys(b.attrs ?? {}).filter((k) => k.startsWith('x-tpw-at-')).length]).filter(([, n]) => n)))()""")


def link_at(ed, text):
    return ed.js("""(text) => {
      const b = tpw.editor.blocks(0, tpw.editor.blockCount()).find((b) => b.text.startsWith(text));
      return b.spans.map((s) => s[3]?.link).find(Boolean) ?? null;
    }""", text)


def link(ed, text, query):
    """Links the first word of the block that starts with `text`."""
    r = ed.leaf(text)
    ed.select(r['start'], r['start'] + len(text.split(' ')[0]))
    ed.press('Mod+k')
    ed.type(query)
    ed.press('Enter')
    ed.page.wait_for_function("document.querySelector('.tpw-link-form').hidden || document.querySelector('.tpw-link-pop').hidden")


def follow(ed, text):
    ed.caret(text, 1)
    ed.press('Alt+Enter')


def entries(ed):
    return ed.js("[...document.querySelectorAll('.tpw-toc-link')].map((a) => a.textContent)")


def wait_entries(ed, want):
    ed.page.wait_for_function("(want) => JSON.stringify([...document.querySelectorAll('.tpw-toc-link')].map((a) => a.textContent)) === JSON.stringify(want)", arg=want)


@test
def the_link_box_finds_headings(ed):
    doc(ed, STORY)
    ed.select(ed.leaf('one')['start'], ed.leaf('one')['start'] + 3)
    ed.press('Mod+k')
    options = "[...document.querySelectorAll('.tpw-link-list [role=option]')].map((o) => o.textContent)"
    eq(ed.js(options), ['First chapter', 'A part of it', 'Second chapter'], 'all of them at first')
    ed.type('CHAP')
    eq(ed.js(options), ['First chapter', 'Second chapter'])
    ed.press('ArrowDown')
    active = "document.getElementById(document.querySelector('.tpw-link-url').getAttribute('aria-activedescendant'))?.textContent"
    eq(ed.js(active), 'Second chapter')
    ed.press('Enter')
    eq(names(ed), {'Second chapter': 1})
    assert re.fullmatch(r'#h[a-z0-9]+', link_at(ed, 'one'))
    eq(ed.js("document.activeElement === tpw.view.root"), True)
    ed.caret('one', 1)
    eq(ed.js("document.querySelector('.tpw-link-open').textContent"), 'Second chapter', 'the chip has its words')
    ed.press('Mod+k')
    eq(ed.js("document.querySelector('.tpw-link-url').value"), 'Second chapter')
    before = link_at(ed, 'one')
    ed.press('Enter')
    eq(link_at(ed, 'one'), before, 'left as it is')
    ed.press('Mod+z')
    eq(link_at(ed, 'one'), None, 'one step')
    eq(names(ed), {'Second chapter': 1}, 'which is not about the heading')

    ed.caret('two', None)
    ed.press('Mod+k')
    ed.type('part')
    ed.press('Enter')
    eq(ed.texts()[4], 'twoA part of it', 'at a caret the words of the heading go in')
    ed.press('Mod+z')
    eq(ed.texts()[4], 'two')

    ed.caret('three', None)
    ed.press('Mod+k')
    ed.type('example.com')
    ed.press('Enter')
    eq(link_at(ed, 'three'), 'https://example.com', 'an address is one still')


@test
def a_link_follows_its_heading(ed):
    doc(ed, STORY)
    link(ed, 'one', 'second')
    follow(ed, 'one')
    eq(chosen(ed), ['Second chapter', 0, 0])
    ed.type('The ')
    ed.caret('The Second chapter', 14)
    ed.press('Backspace')
    follow(ed, 'one')
    eq(chosen(ed)[0], 'The Second chpter', 'edited')

    ed.caret('The Second', 4)
    ed.press('Enter')
    follow(ed, 'one')
    eq(chosen(ed), ['The ', 0, 0], 'split, the first part has it')
    ed.press('Mod+z')

    ed.caret('The Second', 0)
    ed.press('Enter')
    follow(ed, 'one')
    eq(chosen(ed), ['The Second chpter', 0, 0], 'pushed down')
    ed.press('Backspace')
    follow(ed, 'one')
    eq(chosen(ed), ['The Second chpter', 0, 0], 'and up')

    ed.press('Backspace')
    follow(ed, 'one')
    eq(chosen(ed)[0], 'twoThe Second chpter', 'joined to the line above')
    ed.press('Mod+z')

    r = ed.leaf('The Second')
    ed.select(r['start'], r['start'] + r['len'])
    ed.press('Mod+x')
    follow(ed, 'one')
    eq(chosen(ed)[0], 'one', 'gone, and nothing else')
    eq(ed.js("document.querySelector('.tpw-toast:not([hidden])')?.textContent"), 'The heading this link leads to is gone.')
    eq(ed.js("document.querySelector('.tpw-link-open').textContent"), 'The heading this link leads to is gone.')
    ed.caret('intro', 0)
    ed.press('Mod+v')
    follow(ed, 'one')
    eq(chosen(ed)[0].startswith('The Second'), True, 'cut and put in elsewhere')
    eq(sum(names(ed).values()), 1)


@test
def a_copy_of_a_heading_is_another_one(ed):
    doc(ed, STORY)
    link(ed, 'one', 'second')
    r = ed.leaf('Second')
    ed.select(r['start'], r['start'] + r['len'])
    ed.press('Mod+c')
    ed.caret('intro', None)
    ed.press('Enter')
    ed.press('Mod+v')
    eq(ed.texts().count('Second chapter'), 2)
    eq(ed.js("tpw.editor.blocks(0, tpw.editor.blockCount()).filter((b) => Object.keys(b.attrs ?? {}).some((k) => k.startsWith('x-tpw'))).length"), 1)
    follow(ed, 'one')
    ed.js("window.at = tpw.view.index.leafAt(tpw.view.getSelection().head).idx")
    eq(ed.js("window.at") > 3, True, 'the one it was made to')

    # A copy of the link and the heading leads to the copy.
    ed.js("tpw.view.selectAll()")
    ed.press('Mod+c')
    ed.js("tpw.view.setCaret(tpw.view.leaves.at(-1).start + tpw.view.leaves.at(-1).len)")
    ed.press('Enter')
    ed.press('Mod+v')
    links = ed.js("""(() => tpw.editor.blocks(0, tpw.editor.blockCount()).flatMap((b) => b.spans.map((s) => s[3]?.link).filter(Boolean)))()""")
    eq(len(set(links)), 2)


@test
def following_works_in_locked_text_and_long_documents(ed):
    ed.open()
    ed.js("""(() => {
      const lines = Array.from({ length: 6000 }, (_, i) => (i % 100 === 50 ? `Heading ${i}` : `words ${i}`));
      tpw.editor.load(lines.join('\\n'), 0);
      const leaves = tpw.view.index.rowsBetween(0, 6000);
      for (let i = 50; i < 6000; i += 100) tpw.editor.setBlockKind(leaves[i].start, leaves[i].start, 1, 0, 0);
      tpw.view.refresh();
      tpw.view.setCaret(leaves[0].start);
    })()""")
    link(ed, 'words 0', 'Heading 4950')
    ed.caret('words 0', 7)
    ed.js("tpw.view.setReadOnly(true)")
    ed.page.click('a[href^="#h"]')
    eq(chosen(ed), ['Heading 4950', 0, 0])
    ed.page.wait_for_timeout(300)
    top = ed.js("""(() => {
      const el = tpw.view.leaves.find((r) => r.text === 'Heading 4950').el.getBoundingClientRect();
      const box = tpw.view.scroller.getBoundingClientRect();
      return [el.top - box.top, innerHeight];
    })()""")
    assert -5 < top[0] < 200, f'near the top: {top}'


@test
def the_contents_follow_the_headings(ed):
    doc(ed, STORY)
    ed.caret('intro', None)
    choose(ed, 'contents')
    eq(ed.texts()[1], TOC)
    eq(entries(ed), ['First chapter', 'A part of it', 'Second chapter'])
    ed.caret('Second', None)
    ed.type(' <b>x</b>')
    wait_entries(ed, ['First chapter', 'A part of it', 'Second chapter <b>x</b>'])
    eq(ed.js("document.querySelectorAll('.tpw-toc b').length"), 0)
    ed.press('Mod+z')
    wait_entries(ed, ['First chapter', 'A part of it', 'Second chapter'])
    ed.press('Mod+z')
    eq(TOC in ed.texts(), False, 'nothing else in the history')
    ed.press('Mod+Shift+z')
    wait_entries(ed, ['First chapter', 'A part of it', 'Second chapter'])
    ed.page.click('.tpw-toc-link >> nth=1')
    eq(chosen(ed), ['A part of it', 0, 0])
    ed.press('Mod+Alt+0')
    wait_entries(ed, ['First chapter', 'Second chapter'])


@test
def the_contents_are_one_thing(ed):
    doc(ed, STORY)
    ed.caret('intro', None)
    choose(ed, 'contents')
    box = ed.js("(() => { const r = document.querySelector('.tpw-toc').getBoundingClientRect(); return [r.right - 8, r.top + 8]; })()")
    ed.page.mouse.click(*box)
    eq(chosen(ed), [TOC, 0, len(TOC)], 'a click beside the links selects it')
    ed.press('Mod+c')
    ed.press('Backspace')
    eq(TOC in ed.texts(), False)
    ed.press('Mod+z')
    eq(ed.texts().count(TOC), 1)
    ed.caret('three', None)
    ed.press('Mod+v')
    eq(ed.texts().count(TOC), 2, 'copied')
    ed.press('Mod+z')
    box = ed.js("(() => { const r = document.querySelector('.tpw-toc').getBoundingClientRect(); return [r.right - 8, r.top + 8]; })()")
    ed.page.mouse.click(*box)
    ed.press('Alt+Enter')
    eq(ed.js("document.activeElement.textContent"), 'First chapter', 'into its links by key')
    ed.press('End')
    eq(ed.js("document.activeElement.textContent"), 'Second chapter')
    ed.press('Tab')
    eq(ed.texts().count(TOC), 1, 'no key edits from there')
    ed.page.mouse.click(*box)
    ed.press('Alt+Enter')
    ed.press('ArrowDown')
    ed.press('Enter')
    eq(chosen(ed), ['A part of it', 0, 0])


@test
def the_contents_can_be_dragged(ed):
    doc(ed, STORY)
    ed.caret('intro', None)
    choose(ed, 'contents')
    a = ed.js("(() => { const r = document.querySelector('.tpw-toc-link').getBoundingClientRect(); return [r.left + 10, r.top + r.height / 2]; })()")
    b = ed.js("(() => { const r = tpw.view.leaves.find((l) => l.text === 'three').el.getBoundingClientRect(); return [r.left + 40, r.bottom - 1]; })()")
    drag(ed, a, b)
    eq(ed.texts().count(TOC), 1)
    eq(ed.texts().index(TOC) > 2, True, str(ed.texts()))
    ed.press('Mod+z')
    eq(ed.texts()[1], TOC)


@test
def the_contents_can_be_suggested(ed):
    doc(ed, STORY)
    ed.js("tpw.view.setMode('suggest')")
    ed.caret('intro', None)
    choose(ed, 'contents')
    eq(ed.texts()[1], TOC)
    eq(entries(ed), ['First chapter', 'A part of it', 'Second chapter'])
    r = ed.leaf('First')
    ed.select(r['start'], r['start'] + r['len'])
    ed.press('Backspace')
    wait_entries(ed, ['A part of it', 'Second chapter'])
    link(ed, 'three', 'second')
    ed.js("tpw.suggestions.rejectAll()")
    eq(ed.texts(), [t if isinstance(t, str) else t[1] for t in STORY])
    eq(link_at(ed, 'three'), None)


@test
def on_paper_it_is_whole_and_leads_to_the_pages(ed):
    ed.open()
    # More than is drawn at a time, with headings that are not on the screen.
    ed.js("""(toc) => {
      const lines = [toc, 'see it', ...Array.from({ length: 2400 }, (_, i) => (i % 100 ? `words ${i}` : `Heading ${i}`))];
      tpw.editor.load(lines.join('\\n'), 0);
      const leaves = tpw.view.index.rowsBetween(0, lines.length);
      for (let i = 2; i < lines.length; i += 100) tpw.editor.setBlockKind(leaves[i].start, leaves[i].start, 1, 0, 0);
      tpw.view.refresh();
      tpw.view.focus();
      tpw.view.setCaret(leaves[1].start);
    }""", TOC)
    link(ed, 'see it', 'Heading 2300')
    wait_entries(ed, [f'Heading {i}' for i in range(0, 2400, 100)])
    before = ed.html()
    data = ed.page.pdf(format='A4')
    pages = page_texts(data)
    eq([f'Heading {i}' in pages[0] for i in (0, 1200, 2300)], [True] * 3)
    links = page_links(data)
    at = [next(k for k, p in enumerate(pages) if k and f'Heading {i}\n' in p + '\n') if i else 0 for i in range(0, 2400, 100)]
    eq([to for _, to in links], [*at, at[-1]])
    eq(ed.html().count('id="tpw-'), before.count('id="tpw-'), 'nothing of it is left')


@test
def names_never_become_markup(ed):
    evil = '<img src=x onerror="window.hit=1">'
    doc(ed, ['a', [1, evil], TOC])
    wait_entries(ed, [evil])
    ed.caret('a', None)
    ed.press('Mod+k')
    eq(ed.js("document.querySelector('.tpw-link-list').textContent"), evil)
    eq(ed.js("[document.querySelectorAll('.tpw-toc img, .tpw-link-list img').length, window.hit ?? 0]"), [0, 0])


# The mock's peers share the text alone.
@test(backends=['wasm'])
def peers_link_one_heading_at_once(ed):
    page = open_collab(ed.page, ed.backend)
    seqs = page.evaluate("""() => {
      const [a, b] = [...tpwc.clients.values()];
      window.pair = [a, b];
      const at = a.view.leaves[0].start;
      a.view.command((ctx) => { ctx.editor.setBlockKind(at, at, 1, ctx.author, ctx.now()); return null; }, 'block');
      return null;
    }""")
    wait_converged(page)
    out = page.evaluate("""async () => {
      const { linkTo, headingsOf, placeOf } = await import('/src/dom/places.js');
      const links = window.pair.map((c) => linkTo(c.view, headingsOf(c.view)[0]));
      window.links = links;
      return links;
    }""")
    assert out[0] != out[1]
    wait_converged(page)
    found = page.evaluate("""async () => {
      const { placeOf } = await import('/src/dom/places.js');
      return window.pair.map((c) => window.links.map((l) => Boolean(placeOf(c.view, l))));
    }""")
    eq(found, [[True, True], [True, True]], 'both names lead there for both')
    # The contents are drawn by each for itself.
    page.evaluate("""async () => {
      const { insertContents } = await import('/src/dom/breaks.js');
      const { view } = window.pair[0];
      view.setCaret(view.leaves[1].start);
      insertContents(view);
    }""")
    wait_converged(page)
    page.wait_for_function("window.pair.every((c) => c.view.root.querySelector('.tpw-toc-link'))")
    before = page.evaluate("window.pair.map((c) => c.editor.changeSeq())")
    page.wait_for_timeout(500)
    eq(page.evaluate("window.pair.map((c) => c.editor.changeSeq())"), before, 'and nobody sends anything')


if __name__ == '__main__':
    run()
