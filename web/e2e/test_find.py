"""Find and replace, and the word count in the status bar. The bar searches
the core's text, so matches in blocks the 10 MB document has not rendered
are found, counted and scrolled to."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from harness import test, run, eq, MOD  # noqa: E402

BAR = '.wg-find'
INPUT = '.wg-find-input'
COUNT = '.wg-find-count'


def wait_frames(ed, n=3):
    ed.js(f"""new Promise((r) => {{ let k = {n}; const f = () => (--k ? requestAnimationFrame(f) : r()); requestAnimationFrame(f); }})""")


def open_find(ed, query=None, replace=False):
    ed.js('wg.view.focus()')
    ed.press('Mod+h' if replace else 'Mod+f')
    ed.page.wait_for_selector(f'{BAR}:not([hidden])')
    if query is not None:
        ed.page.fill(INPUT, query)
        # fill() sets the value and fires one input event, as typing does.
    return ed


def label(ed):
    return ed.page.inner_text(COUNT)


def highlighted(ed, name='find'):
    return ed.js("(n) => [...(CSS.highlights.get(wg.view.highlights.nameOf(n)) ?? [])].map((r) => r.toString())", name)


def wait_big_search(ed, query):
    ed.page.fill(INPUT, query)
    ed.page.wait_for_function(
        "(q) => wg.find.res?.query === q && !wg.find._run && !wg.find._stale",
        arg=query, timeout=30000)


def load_big(ed):
    ed.open()
    ed.page.click('#big-btn')
    ed.page.wait_for_function('window.wg.bigLoadMs', timeout=60000)
    ed.page.wait_for_function('wg.wordCount.doc !== null', timeout=30000)
    ed.js('wg.view.focus()')


@test
def mod_f_opens_the_bar_and_highlights_every_match(ed):
    ed.open()
    open_find(ed, 'the')
    focused = ed.js("document.activeElement.className")
    assert 'wg-find-input' in focused, focused
    n = ed.js("[...wg.editor.text(0, wg.editor.len()).matchAll(/the/gi)].length")
    assert n >= 2, n
    eq(label(ed), f'1 of {n}')
    shown = highlighted(ed) + highlighted(ed, 'find-current')
    eq(len(shown), n)
    assert all(s.lower() == 'the' for s in shown), shown
    eq(len(highlighted(ed, 'find-current')), 1)


@test
def straight_quotes_find_the_curly_ones_typing_makes(ed):
    ed.open()
    ed.js("wg.editor.load('', 0); wg.view.refresh(); wg.view.focus(); wg.view.setCaret(wg.view.index.firstLeaf().start)")
    ed.type('it\'s "fine" today')
    eq(ed.texts(), ['it\u2019s \u201cfine\u201d today'])
    for query, found in (("it's", 'it\u2019s'), ('"fine"', '\u201cfine\u201d'), ('it\u2019s', 'it\u2019s')):
        open_find(ed, query)
        eq((label(ed), highlighted(ed, 'find-current')), ('1 of 1', [found]))
        ed.press('Escape')


@test
def browser_find_shortcut_is_taken_and_the_bar_reopens(ed):
    ed.open()
    open_find(ed, 'bold')
    ed.press('Escape')
    assert ed.js("document.querySelector('.wg-find').hidden")
    eq(highlighted(ed), [])
    # Reopening keeps the query and focuses it.
    ed.press('Mod+f')
    ed.page.wait_for_selector(f'{BAR}:not([hidden])')
    eq(ed.page.input_value(INPUT), 'bold')


@test
def enter_and_shift_enter_and_arrows_move_between_matches(ed):
    ed.open()
    open_find(ed, 'e')
    n = int(ed.js("wg.find.res.starts.length"))
    assert n > 5, n
    eq(label(ed), f'1 of {n}')
    ed.press('Enter')
    eq(label(ed), f'2 of {n}')
    ed.press('Enter')
    ed.press('Shift+Enter')
    eq(label(ed), f'2 of {n}')
    ed.press('ArrowDown')
    eq(label(ed), f'3 of {n}')
    ed.press('ArrowUp')
    ed.press('ArrowUp')
    ed.press('ArrowUp')
    eq(label(ed), f'{n} of {n}', 'wraps from the first match to the last')
    eq(len(highlighted(ed, 'find-current')), 1)
    # The editor's selection is untouched while the bar is used, so the
    # keystrokes never leave the find input.
    assert 'wg-find-input' in ed.js('document.activeElement.className')


@test
def escape_returns_focus_with_the_selection_on_the_current_match(ed):
    ed.open()
    open_find(ed, 'underlined')
    ed.press('Escape')
    assert ed.js("document.querySelector('.wg-find').hidden")
    assert ed.js("document.activeElement.id === 'editor' || document.getElementById('editor').contains(document.activeElement)")
    sel = ed.sel()
    eq(ed.js('(s) => wg.editor.textContent(s.anchor, s.head)', sel), 'underlined')
    ed.type('X')
    assert 'Xunderlined' not in ' '.join(ed.texts()) and 'X' in ed.js("wg.view.leaves.map((l) => l.text).join('|')")


@test
def escape_inside_the_editor_closes_the_bar_too(ed):
    ed.open()
    open_find(ed, 'bold')
    ed.js('wg.view.focus()')
    ed.press('Escape')
    assert ed.js("document.querySelector('.wg-find').hidden")


@test
def a_panel_that_opens_beside_the_text_is_not_under_the_bar(ed):
    ed.page.set_viewport_size({'width': 1400, 'height': 900})
    ed.open('versionPause=600000')
    open_find(ed, 'the')
    sides = "['.wg-find', '.wg-versions'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; })"
    before = ed.js(sides)[0]
    ed.js('wg.ed.ui.versions.open()')
    wait_frames(ed)
    bar, panel = ed.js(sides)
    assert bar[1] <= panel[0], (bar, panel)
    ed.js('wg.ed.ui.versions.close()')
    wait_frames(ed)
    eq(ed.js(sides)[0], before)


@test
def in_a_page_read_from_the_right_the_bar_is_at_the_left_and_the_outline_stays_clear(ed):
    ed.page.set_viewport_size({'width': 1400, 'height': 900})
    ed.open()
    ed.js("document.documentElement.dir = 'rtl'; wg.ed.ui.outline.open()")
    open_find(ed, 'the')
    sides = "['.wg-find', '.wg-outline', '#editor'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; })"
    bar, outline, text = ed.js(sides)
    assert bar[1] <= outline[0], (bar, outline)
    assert bar[0] < text[0] + 60, ('at the corner where the lines end', bar, text)
    # And back at the right when it is read from the left again.
    ed.js("document.documentElement.dir = 'ltr'; dispatchEvent(new Event('resize'))")
    wait_frames(ed)
    bar, outline, text = ed.js(sides)
    assert outline[1] <= bar[0] and bar[1] > text[1] - 60, (bar, outline, text)


@test
def match_case_whole_word_and_regex_toggles(ed):
    ed.open()
    ed.js("wg.editor.load('Cat cat concat CAT cat_x cats', 0); wg.view.refresh()")
    open_find(ed, 'cat')
    eq(label(ed), '1 of 6')
    ed.page.click('.wg-find-opt[title^="Match case"]')
    eq(label(ed), '1 of 4')
    ed.page.click('.wg-find-opt[title^="Whole word"]')
    eq(label(ed), '1 of 1')
    ed.page.click('.wg-find-opt[title^="Match case"]')
    eq(label(ed), '1 of 3')
    ed.page.click('.wg-find-opt[title^="Whole word"]')
    ed.page.click('.wg-find-opt[title^="Regular"]')
    ed.page.fill(INPUT, 'c[aeiou]ts$')
    eq(ed.js('wg.find.res.starts.length'), 1, 'regex anchors at the block end')
    ed.page.fill(INPUT, '(')
    eq(label(ed), 'Invalid pattern')
    assert ed.js("document.querySelector('.wg-find-input').classList.contains('invalid')")
    eq(highlighted(ed), [])


@test
def matches_never_cross_blocks(ed):
    ed.open()
    ed.js("wg.editor.load('one two\\nthree four', 0); wg.view.refresh()")
    open_find(ed, 'two')
    ed.page.click('.wg-find-opt[title^="Regular"]')
    ed.page.fill(INPUT, 'two\\s*three')
    eq(label(ed), 'No results')
    ed.page.fill(INPUT, 'two.three')
    eq(label(ed), 'No results')
    ed.page.fill(INPUT, '\\w+$')
    eq(label(ed), '1 of 2')


@test
def selection_prefills_the_query(ed):
    ed.open()
    start = ed.leaf('Wordgard DOM view')['start']
    ed.select(start + 9, start + 12)
    ed.press('Mod+f')
    ed.page.wait_for_selector(f'{BAR}:not([hidden])')
    eq(ed.page.input_value(INPUT), 'DOM')


@test
def highlights_survive_rerenders_and_follow_edits(ed):
    ed.open()
    open_find(ed, 'bold')
    eq(len(highlighted(ed) + highlighted(ed, 'find-current')), 1)
    ed.js('wg.view.focus()')
    ed.caret('Wordgard DOM view', None)
    ed.type(' bold')
    # Highlights drop while the text moves, then the search catches up.
    ed.page.wait_for_function("wg.find.res && !wg.find._stale && wg.find.res.starts.length === 2", timeout=5000)
    eq(len(highlighted(ed) + highlighted(ed, 'find-current')), 2)
    eq(ed.js("document.querySelector('.wg-find-input') === document.activeElement"), False)


@test
def replace_current_and_undo(ed):
    ed.open()
    ed.js("wg.editor.load('foo one\\nfoo two\\nbar foo', 0); wg.view.refresh()")
    open_find(ed, 'foo', replace=True)
    assert ed.js("!document.querySelector('.wg-find-replace-row').hidden")
    ed.page.fill('.wg-find-replace', 'quux')
    ed.page.click('.wg-find-replace-one')
    eq(ed.texts(), ['quux one', 'foo two', 'bar foo'])
    eq(label(ed), '1 of 2', 'the next match is current')
    ed.page.click('.wg-find-replace-one')
    eq(ed.texts(), ['quux one', 'quux two', 'bar foo'])
    # Focus stays in the bar so Replace can be clicked again.
    assert ed.js("document.querySelector('.wg-find').contains(document.activeElement)")
    ed.js('wg.view.focus()')
    ed.press('Mod+z')
    eq(ed.texts(), ['quux one', 'foo two', 'bar foo'])


@test
def replace_all_is_one_undo_step_and_keeps_marks(ed):
    ed.open()
    # Bold "foo" next to plain "foo", plus an italic one.
    ed.js("""(() => {
      wg.editor.load('xfoo plain foo\\nfoo italic', 0);
      wg.view.refresh();
      const rows = wg.view.index.rowsBetween(0, wg.editor.blockCount()).filter((r) => r.leaf);
      wg.editor.toggleMark(rows[0].start + 1, rows[0].start + 4, 1, true, 0, 0);
      wg.editor.toggleMark(rows[1].start, rows[1].start + 3, 2, true, 0, 0);
      wg.view.refresh();
    })()""")
    open_find(ed, 'foo', replace=True)
    ed.page.fill('.wg-find-replace', 'barbaz')
    ed.page.click('.wg-find-replace-all')
    eq(ed.texts(), ['xbarbaz plain barbaz', 'barbaz italic'])
    runs = ed.js("""wg.view.index.rowsBetween(0, wg.editor.blockCount()).filter((r) => r.leaf).map((r) => {
      const out = []; let pos = 0;
      for (const [len, , marks] of r.spans) {
        if (pos >= r.text.length) break;
        const text = r.text.slice(pos, pos + len);
        if (out.length && out[out.length - 1][1] === marks) out[out.length - 1][0] += text;
        else out.push([text, marks]);
        pos += len;
      }
      return out;
    })""")
    eq(runs[0], [['x', 0], ['barbaz', 1], [' plain barbaz', 0]])
    eq(runs[1], [['barbaz', 2], [' italic', 0]])
    assert 'Replaced 3' in label(ed), label(ed)
    ed.js('wg.view.focus()')
    ed.press('Mod+z')
    eq(ed.texts(), ['xfoo plain foo', 'foo italic'])
    ed.press('Mod+Shift+z')
    eq(ed.texts(), ['xbarbaz plain barbaz', 'barbaz italic'])


@test
def regex_replacement_templates_and_enter_in_the_replace_field(ed):
    ed.open()
    ed.js("wg.editor.load('ann@home bob@work', 0); wg.view.refresh()")
    open_find(ed, '(\\w+)@(\\w+)', replace=True)
    ed.page.click('.wg-find-opt[title^="Regular"]')
    ed.page.fill('.wg-find-replace', '$2:$1')
    ed.page.press('.wg-find-replace', 'Enter')
    eq(ed.texts(), ['home:ann bob@work'])
    ed.page.press('.wg-find-replace', 'Enter')
    eq(ed.texts(), ['home:ann work:bob'])


@test
def overlay_rectangles_when_the_highlight_api_is_unavailable(ed):
    ed.open('findOverlay=1')
    open_find(ed, 'bold')
    eq(ed.js("CSS.highlights.size"), 0)
    rects = ed.js("document.querySelectorAll('.wg-find-layer .wg-find-rect').length")
    assert rects >= 1, rects
    # Nothing was added to the editable DOM.
    eq(ed.js("document.querySelectorAll('#editor .wg-find-rect, #editor [class*=find]').length"), 0)
    box = ed.js("""(() => {
      const r = document.querySelector('.wg-find-rect.current').getBoundingClientRect();
      const w = [...document.querySelectorAll('#editor strong, #editor b')].map((e) => e.getBoundingClientRect());
      return { rect: [r.left, r.top, r.width, r.height], word: w.map((b) => [b.left, b.top, b.width, b.height]) };
    })()""")
    assert any(abs(box['rect'][0] - w[0]) < 3 and abs(box['rect'][1] - w[1]) < 8 for w in box['word']), box


@test
def the_editable_dom_gets_no_find_markup(ed):
    ed.open()
    before = ed.html()
    open_find(ed, 'e')
    ed.press('Enter')
    eq(ed.html(), before)


@test
def word_count_for_the_document_and_the_selection(ed):
    ed.open()
    ed.page.wait_for_function('wg.wordCount.doc !== null', timeout=5000)
    expect = ed.js("""(() => {
      const t = wg.view.index.rowsBetween(0, wg.editor.blockCount()).filter((r) => r.leaf && !r.atom).map((r) => r.text);
      return { words: t.join(' ').split(/\\s+/).filter((w) => /[\\p{L}\\p{N}]/u.test(w)).length, chars: t.join('').length };
    })()""")
    got = ed.js("({ w: +wg.wordCount.el.dataset.words, c: +wg.wordCount.el.dataset.chars })")
    eq([got['w'], got['c']], [expect['words'], expect['chars']])
    text = ed.page.inner_text('#wordcount')
    assert text.startswith(f"{expect['words']:,} words"), text
    # Typing updates it after a pause.
    ed.js('wg.view.focus()')
    ed.caret('Wordgard DOM view', None)
    ed.type(' plus three words')
    ed.page.wait_for_function(f"+wg.wordCount.el.dataset.words === {expect['words'] + 3}", timeout=5000)
    # A selection shows "n of m".
    leaf = ed.leaf('Wordgard DOM view')
    ed.select(leaf['start'], leaf['start'] + len('Wordgard DOM'))
    ed.page.wait_for_function("wg.wordCount.el.dataset.selWords === '2'", timeout=5000)
    assert ' of ' in ed.page.inner_text('#wordcount'), ed.page.inner_text('#wordcount')
    ed.caret('Wordgard DOM view', 0)
    ed.page.wait_for_function("wg.wordCount.el.dataset.selWords === undefined", timeout=5000)


@test(backends=['wasm'])
def finds_and_scrolls_to_a_match_in_an_unrendered_block(ed):
    load_big(ed)
    # A phrase from a block far below the first screen, which is not rendered.
    # Long, because the text is random and a short one can be everywhere in it.
    info = ed.js("""(() => {
      for (let idx = 150000; idx < 150200; idx++) {
        const t = wg.editor.blocks(idx, idx + 1)[0].text;
        // The sample's one long line of code is there thousands of times.
        if (t.length > 60 && !t.startsWith('class Node')) return { idx, phrase: t.slice(10, 58) };
      }
    })()""")
    assert ed.js('(i) => !wg.view.leaves.some((l) => l.idx === i)', info['idx']), 'the block starts out unrendered'
    open_find(ed, info['phrase'])
    ed.page.wait_for_function("wg.find.res && !wg.find._run && !wg.find._stale", timeout=30000)
    n = ed.js('wg.find.res.starts.length')
    far = ed.js("(idx) => wg.find.res.starts.findIndex((s) => wg.editor.blockAt(s) === idx)", info['idx'])
    assert far >= 0 and far < 50, (n, far)
    for _ in range(far):
        ed.press('Enter')
    ed.page.wait_for_function(
        """(() => {
          const r = wg.view.highlights.rangeOf(wg.find.res.starts[wg.find.index], wg.find.res.ends[wg.find.index]);
          if (!r) return false;
          const q = r.getClientRects()[0], b = document.getElementById('scroller').getBoundingClientRect();
          return Boolean(q) && q.top >= b.top && q.bottom <= b.bottom;
        })()""", timeout=10000)
    eq(ed.page.get_attribute(COUNT, 'data-index'), str(far))
    wait_frames(ed, 3)
    shown = highlighted(ed, 'find-current')
    eq(len(shown), 1)
    eq(shown[0].lower(), info['phrase'].lower())
    return {'matches': n, 'search_ms': round(ed.js('wg.find.stats.lastSearchMs'), 1)}


@test(backends=['wasm'])
def the_end_of_the_read_for_suggestions_searches_again_only_for_struck_text(ed):
    load_big(ed)
    # Near the end, which is read last.
    row = ed.js("""(() => {
      for (let idx = 150000; ; idx++) {
        const { text, pos: start } = wg.editor.blocks(idx, idx + 1)[0];
        if (text.length > 60 && !text.startsWith('class Node')) return { start, text: text.slice(0, 40) };
      }
    })()""")
    settled = """() => { const f = wg.find;
      return Boolean(f.res) && !f._research && !f._timer && !f._run && !f._stale; }"""
    for struck in (False, True):
        if struck:
            ed.js("wg.view.setMode('suggest')")
            ed.select(row['start'], row['start'] + 40)
            ed.press('Backspace')
        open_find(ed, row['text'])
        ed.page.wait_for_function(settled, timeout=30000)
        # As in a document just opened: a search while it is still being read.
        pending = ed.js("""() => {
          const f = wg.find, index = f._suggested;
          index.entries = [];
          index._pending = [[0, wg.editor.len()]];
          f._docVersion++;
          f._runSearch();
          window.stales = 0;
          const real = f._onDocChange;
          f._onDocChange = function () { window.stales++; return real.call(this); };
          return Boolean(f._research);
        }""")
        assert pending, 'the document is still being read'
        ed.page.wait_for_function(settled, timeout=30000)
        eq(ed.js('window.stales'), int(struck))
        at = ed.js('(s) => wg.find.res.starts.includes(s)', row['start'])
        eq(at, not struck, 'struck text is not found')
        ed.js('() => { delete wg.find._onDocChange; }')


@test(backends=['wasm'])
def a_search_made_again_still_brings_the_match_into_view(ed):
    load_big(ed)
    # A peer's edit, or the end of the read for suggestions, searches again.
    # Here that comes while the first search waits, and while it scrolls.
    for idx, again in ((150000, 'find._timer'), (60000, 'find._unrevealed && !find._timer && !find._run')):
        phrase = ed.js("""(from) => {
          for (let idx = from; ; idx++) {
            const t = wg.editor.blocks(idx, idx + 1)[0].text;
            if (t.length > 60 && !t.startsWith('class Node')) return t.slice(10, 58);
          }
        }""", idx)
        open_find(ed)
        ed.js("""([phrase, when]) => new Promise((done) => {
          const { find } = wg, ready = new Function('find', `return ${when}`);
          find.input.value = phrase;
          find.input.dispatchEvent(new Event('input', { bubbles: true }));
          const wait = () => {
            if (!ready(find)) return void requestAnimationFrame(wait);
            find._onDocChange();
            done();
          };
          wait();
        })""", [phrase, again])
        ed.page.wait_for_function("""() => {
          const { find } = wg;
          if (!find.res || find._stale || find._run || find.index < 0) return false;
          const q = wg.view.highlights.rangeOf(find.res.starts[find.index], find.res.ends[find.index])?.getClientRects()[0];
          const b = document.getElementById('scroller').getBoundingClientRect();
          return Boolean(q) && q.top >= b.top && q.bottom <= b.bottom;
        }""", timeout=8000)
        eq([s.lower() for s in highlighted(ed, 'find-current')], [phrase.lower()])


@test(backends=['wasm'])
def replace_all_on_the_ten_megabyte_document(ed):
    load_big(ed)
    before = ed.js('wg.editor.len()')
    open_find(ed, 'lorem', replace=True)
    wait_big_search(ed, 'lorem')
    n = ed.js('wg.find.res.starts.length')
    assert n > 5000, n
    ed.page.fill('.wg-find-replace', 'LOREM')
    ed.page.click('.wg-find-replace-all')
    ms = ed.js('wg.find.stats.lastReplaceMs')
    eq(ed.js('wg.find.stats.lastReplaceCount'), n)
    eq(ed.js("[...wg.editor.text(0, wg.editor.len()).matchAll(/lorem/g)].length"), 0)
    eq(ed.js('wg.editor.len()'), before)
    after_hash = ed.js('wg.editor.docHash()')
    ed.js('wg.view.focus()')
    ed.press('Mod+z')
    eq(ed.js('wg.editor.len()'), before)
    eq(ed.js("[...wg.editor.text(0, wg.editor.len()).matchAll(/LOREM/g)].length"), 0, 'one undo brings every match back')
    assert ed.js('wg.editor.docHash()') != after_hash
    ed.press('Mod+Shift+z')
    eq(ed.js('wg.editor.docHash()'), after_hash)
    return {'matches': n, 'replace_all_ms': round(ms), 'search_ms': round(ed.js('wg.find.stats.lastSearchMs'), 1)}


@test(backends=['wasm'])
def word_count_of_the_ten_megabyte_document_and_typing_stays_fast(ed):
    load_big(ed)
    words = ed.js('wg.wordCount.doc.words')
    assert words > 1000000, words
    open_find(ed, 'dolor')
    wait_big_search(ed, 'dolor')
    ed.js('wg.view.focus()')
    ed.caret(ed.js('wg.view.leaves[3].text.slice(0, 3)'), 2, nth=0)
    ed.type('warm')
    ed.js('wg.view.stats.inputMs.length = 0')
    ed.type('typing with the find bar and the word count on ' * 2)
    times = sorted(ed.js('wg.view.stats.inputMs.slice()'))
    p95 = times[int(len(times) * 0.95)]
    assert p95 < 16, f'p95 {p95:.2f} ms'
    # The count catches up after the pause: "typing with ..." adds words.
    ed.page.wait_for_function(f"wg.wordCount.doc.words > {words} && !wg.wordCount.el.classList.contains('pending')", timeout=30000)
    return {'words': words, 'keystroke_ms_p95': round(p95, 3)}


@test(backends=['wasm'])
def matches_found_late_do_not_scroll_a_writer_away(ed):
    load_big(ed)
    # A word that is only at the end, so that showing it scrolls far.
    ed.js("wg.editor.applyEdit(wg.editor.len(), wg.editor.len(), ' zyzzyva', 1, 0, 0); wg.view._sync()")
    open_find(ed, 'e')
    wait_big_search(ed, 'e')
    ed.js("wg.view.scroller.scrollTop = 0")
    # Whoever goes back to the text before the search is through and writes on
    # has the search run anew for what was written.
    ed.page.fill(INPUT, 'zyzzyva')
    ed.js("wg.view.focus(); wg.view.setCaret(3)")
    ed.type('ab')
    ed.page.wait_for_function("wg.find.res?.query === 'zyzzyva' && !wg.find._run && !wg.find._stale", timeout=30000)
    ed.page.wait_for_timeout(400)
    eq(ed.js("[wg.view.scroller.scrollTop < 200, wg.view.hasFocus(), wg.find.res.starts.length]"), [True, True, 1])
    # The arrows of the bar go there all the same.
    ed.page.click('.wg-find-next')
    ed.page.wait_for_function("wg.view.scroller.scrollTop > 10000")


if __name__ == '__main__':
    run()
