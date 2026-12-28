"""Decorations: ranges painted through CSS.highlights, never through the DOM,
and one view's highlights apart from another's."""
from harness import test, eq, run
from test_composition import cdp, comp, commit

CODE = ['const a = 1; // \U0001F600', '/* over', 'two lines */', "return 'x'", '日本 let']

SETUP = """async (a) => {
  const v = tpw.view, e = tpw.editor;
  e.load(a.lines.join('\\n'), 0);
  if (a.lang) {
    const last = e.blockCount() - 1;
    const at = (i) => e.blocks(i, i + 1)[0].pos ?? a.lines.slice(0, i).join('\\n').length + (i ? 1 : 0);
    e.setBlockKind(at(0), at(last), 8, 1, 1);
    e.setBlockAttr(at(0), at(last), 'lang', a.lang, 1, 2);
  }
  v.refresh();
  v.focus();
  v.setCaret(v.leaves[0].start);
}"""


def code(ed, lines=CODE, lang='javascript'):
    ed.open()
    ed.page.evaluate(SETUP, {'lines': lines, 'lang': lang})
    settle(ed)


def settle(ed):
    ed.js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')


def shown(ed, name):
    return ed.js("(n) => [...(CSS.highlights.get(tpw.view.highlights.nameOf(n)) ?? [])].map((r) => r.toString())", name)


@test
def code_is_coloured_without_a_node(ed):
    code(ed)
    eq(shown(ed, 'code-keyword'), ['const', 'return', 'let'])
    eq(shown(ed, 'code-number'), ['1'])
    eq(shown(ed, 'code-string'), ["'x'"])
    eq(shown(ed, 'code-comment'), ['// \U0001F600', '/* over', 'two lines */'])
    eq(ed.js("document.querySelectorAll('#editor pre *:not(code)').length"), 0, 'no extra DOM nodes')
    colour = ed.js("getComputedStyle(document.querySelector('#editor pre'), `::highlight(${tpw.view.highlights.nameOf('code-keyword')})`).color")
    eq(colour, 'rgb(207, 34, 46)')
    ed.caret('const a', 9)
    ed.type('0 + `')
    settle(ed)
    eq(shown(ed, 'code-number'), ['0'], 'repainted after an edit')
    ed.js('tpw.offCode()')
    settle(ed)
    eq(ed.js('CSS.highlights.size'), 0, 'gone with the plugin')


@test
def an_ime_commits_inside_coloured_code(ed):
    code(ed)
    ed.caret('return', None)
    s = cdp(ed)
    comp(s, 'に')
    comp(s, 'にほ')
    assert ed.js('!!tpw.view.composing')
    # A render for another reason must not disturb the word being composed.
    ed.js("tpw.view.redecorate()")
    settle(ed)
    eq(sorted(shown(ed, 'code-keyword')), ['const', 'let', 'return'], 'the line keeps its colours')
    assert ed.js('!!tpw.view.composing'), 'still composing'
    commit(s, '日本')
    ed.page.wait_for_function('!tpw.view.composing')
    settle(ed)
    eq(ed.leaf('return')['text'], "return 'x'日本")
    eq(shown(ed, 'code-keyword'), ['const', 'return', 'let'])
    ed.type(' if')
    settle(ed)
    eq(shown(ed, 'code-keyword'), ['const', 'return', 'if', 'let'])


@test
def a_peers_edit_recolours(ed):
    code(ed)
    ed.js("""(() => {
      const e = tpw.editor, own = e.collabSendable();
      if (own) e.collabReceive(own.batch, true, []);
      const p = new e.constructor();
      p.fromJSON(e.toJSON());
      const at = tpw.view.leaves[3].start;
      p.applyEdit(at, at, 'if ', 7, 1);
      tpw.view.applyRemote(p.collabSendable().batch, false);
    })()""")
    settle(ed)
    eq(shown(ed, 'code-keyword'), ['const', 'if', 'return', 'let'])


@test
def a_plugin_paints_what_is_near_the_window(ed):
    """10000 lines, of which only those about to be seen are asked for."""
    ed.open()
    ed.js("""(() => {
      const v = tpw.view;
      tpw.editor.load(Array.from({ length: 10000 }, (_, i) => `row ${i} \\u{1F600} todo`).join('\\n'), 0);
      v.refresh();
      window.asked = [];
      v.use({
        name: 'todo', highlights: { todo: 'background-color: rgb(1, 2, 3)' },
        decorate(view, { from, to }) {
          const blocks = view.textBlocks(from, to);
          asked.push(blocks.length);
          return blocks.map((b) => ({ from: b.pos + b.text.length - 4, to: b.pos + b.text.length, name: 'todo' }));
        },
      });
    })()""")
    settle(ed)
    first = shown(ed, 'todo')
    assert 20 < len(first) < 400 and set(first) == {'todo'}, len(first)
    ed.js("document.getElementById('scroller').scrollTop = 120000")
    ed.page.wait_for_timeout(300)
    seen = ed.js("""(() => {
      const box = document.getElementById('scroller').getBoundingClientRect();
      const marks = [...CSS.highlights.get(tpw.view.highlights.nameOf('todo'))].map((r) => r.startContainer.parentElement);
      const visible = tpw.view.leaves.filter((l) => { const r = l.el.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; });
      return { visible: visible.length, bare: visible.filter((l) => !marks.includes(l.el)).length };
    })()""")
    assert seen['visible'] > 5, seen
    eq(seen['bare'], 0)
    assert max(ed.js('asked')) < 600, ed.js('asked')


@test
def scrolling_a_page_drawn_whole_paints_on(ed):
    ed.open()
    ed.js("""(() => {
      tpw.editor.load(Array.from({ length: 1500 }, (_, i) => `row ${i}`).join('\\n'), 0);
      tpw.view.refresh();
      tpw.view.use({ highlights: { all: 'color: red' }, decorate: (v, { from, to }) => [{ from, to, name: 'all' }] });
    })()""")
    settle(ed)
    before = shown(ed, 'all')
    assert before[0] == 'row 0' and len(before) < 200, len(before)
    ed.js("document.getElementById('scroller').scrollTop = 20000")
    settle(ed)
    after = shown(ed, 'all')
    assert 'row 0' not in after and len(after) < 300, after[:2]


@test
def a_decoration_spans_formats_and_skips_atoms(ed):
    ed.open()
    ed.js("""(() => {
      const v = tpw.view;
      v.use({ highlights: { all: 'color: red' }, decorate: (view, { from, to }) => [{ from, to, name: 'all' }, { from: 0, to: 9, name: 'bad name' }] });
    })()""")
    settle(ed)
    drawn = ed.js("tpw.view.leaves.filter((l) => !l.atom && l.len).map((l) => l.text.replace(/\\u2028/g, '\\n'))")
    eq(shown(ed, 'all'), drawn, 'one range per block, table cells too')


@test
def a_broken_decorator_is_said_once_and_harms_nothing(ed):
    code(ed)
    errors = []
    ed.page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    ed.js("void tpw.view.use({ name: 'broken', decorate() { throw new Error('x'); } })")
    settle(ed)
    ed.caret('return', None)
    ed.type('if')
    settle(ed)
    eq(shown(ed, 'code-keyword'), ['const', 'return', 'if', 'let'])
    eq(len(errors), 1, errors)


@test
def two_editors_keep_their_own_find(ed):
    ed.open()
    out = ed.js("""(async () => {
      const { DomView } = await import('/src/dom/dom-view.js');
      const { FindBar } = await import('/src/dom/find.js');
      const mount = (text) => {
        const box = document.createElement('div');
        box.innerHTML = '<div><div></div></div>';
        document.body.append(box);
        const editor = new tpw.editor.constructor();
        editor.load(text, 0);
        const view = new DomView(box.querySelector('div > div'), editor);
        const find = new FindBar({ container: box, scope: box });
        find.attach(view);
        return { view, find };
      };
      const a = mount('foo one\\nfoo two foo'), b = mount('bar bar\\nfoo');
      const count = (x) => ['find', 'find-current'].reduce((n, k) => n + (CSS.highlights.get(x.view.highlights.nameOf(k))?.size ?? 0), 0);
      const search = (x, q) => { x.find.open(); x.find.input.value = q; x.find.input.dispatchEvent(new Event('input')); };
      const wait = () => new Promise((r) => setTimeout(r, 400));
      search(a, 'foo');
      await wait();
      const first = count(a);
      search(b, 'bar');
      await wait();
      const both = [count(a), count(b)];
      b.find.close();
      const closed = [count(a), count(b)];
      a.view.destroy();
      b.view.destroy();
      return { first, both, closed, left: CSS.highlights.size };
    })()""")
    eq(out, {'first': 3, 'both': [3, 2], 'closed': [3, 0], 'left': 0})


@test
def destroying_the_view_clears_its_highlights(ed):
    code(ed)
    assert ed.js('CSS.highlights.size') > 0
    # Its rules are a sheet the document adopted, or a <style> element in a
    # browser that has no such sheets (dom/style.js).
    count = "document.querySelectorAll('style').length + document.adoptedStyleSheets.length"
    styles = ed.js(count)
    ed.js('tpw.view.destroy()')
    settle(ed)
    eq(ed.js('CSS.highlights.size'), 0)
    assert ed.js(count) < styles, 'and its style'


@test
def an_atom_may_redraw_itself_and_hold_a_field(ed):
    ed.open()
    out = ed.js("""(async () => {
      const { DomView } = await import('/src/dom/dom-view.js');
      const box = document.createElement('div');
      box.innerHTML = '<div><div id="host"></div></div>';
      document.body.append(box);
      const editor = new tpw.editor.constructor();
      editor.load('before\\n[[poll]]\\nafter', 0);
      const view = window.v2 = new DomView(document.getElementById('host'), editor, { atoms: { poll: {
        match: ({ text }) => text === '[[poll]]' && { votes: 3 },
        toDOM(atom, { doc }) {
          const el = doc.createElement('div');
          el.innerHTML = '<b></b><input id="field">';
          setTimeout(() => { el.firstChild.textContent = `${atom.votes} votes`; });
          return el;
        },
      } } });
      const renders = view.stats.renders;
      await new Promise((r) => setTimeout(r, 100));
      return { text: box.querySelector('b').textContent, same: view.stats.renders === renders, doc: editor.blocks(0, 3).map((b) => b.text) };
    })()""")
    eq(out, {'text': '3 votes', 'same': True, 'doc': ['before', '[[poll]]', 'after']})
    ed.page.click('#field')
    ed.type('hi')
    ed.press('Backspace')
    eq(ed.js("[field.value, v2.editor.blocks(0, 3).map((b) => b.text).join()]"), ['h', 'before,[[poll]],after'])


if __name__ == '__main__':
    run()
