"""A host's x- attributes in the page: data-x- on the run or the block, kept
up to date, and carried through the File menu's HTML."""
from harness import test, eq, run


def mention(ed, text='Treapwriter', value='u1 "\U0001F600"'):
    at = ed.leaf(text)['start']
    ed.js("(a) => { tpw.editor.setMarkAttr(a.at, a.at + 11, 'x-mention', a.value, 1, 1); tpw.view.refresh(); }", {'at': at, 'value': value})
    return at


def mentions(ed):
    return ed.js("[...document.querySelectorAll('#editor [data-x-mention]')].map((e) => [e.nodeName, e.dataset.xMention, e.textContent])")


@test
def a_mark_attribute_is_on_its_run(ed):
    ed.open()
    at = mention(ed)
    eq(mentions(ed), [['SPAN', 'u1 "\U0001F600"', 'Treapwriter']])
    # Typed at its edge, text stays outside: nobody but the host knows whether
    # it belongs.
    ed.select(at + 11, at + 11)
    ed.type('s')
    eq(mentions(ed)[0][2], 'Treapwriter')
    ed.js("(at) => { tpw.editor.setMarkAttr(at, at + 11, 'x-mention', null, 1, 1); tpw.view.refresh(); }", at)
    eq(mentions(ed), [])


@test
def a_block_attribute_is_on_its_element_and_goes_again(ed):
    ed.open()
    at = ed.leaf('Treapwriter')['start']
    read = "(() => { const e = tpw.view.leaves[0].el; return [e.dataset.xId ?? null, e.dataset.xB ?? null]; })()"
    ed.js("(at) => { window.el = tpw.view.leaves[0].el; tpw.editor.setBlockAttr(at, at, 'x-id', '7', 1, 1); tpw.view.refresh(); }", at)
    eq(ed.js(read), ['7', None])
    ed.js("(at) => { tpw.editor.setBlockAttr(at, at, 'x-id', null, 1, 1); tpw.editor.setBlockAttr(at, at, 'x-b', '', 1, 1); tpw.view.refresh(); }", at)
    eq(ed.js(read), [None, ''])
    eq(ed.js('window.el === tpw.view.leaves[0].el'), True, 'on the element that was there')


@test
def a_table_and_its_cells_show_theirs(ed):
    ed.open()
    out = ed.js("""(() => {
      const e = tpw.editor, t = tpw.view.rows.find((r) => r.kind === 11);
      e.setBlockAttrAt(t.idx, 'x-t', '1', 1, 1);
      e.setBlockAttrAt(t.idx + 1, 'x-r', '2', 1, 1);
      e.setBlockAttrAt(t.idx + 2, 'x-c', '3', 1, 1);
      tpw.view.refresh();
      const q = (s) => document.querySelectorAll('#editor ' + s).length;
      const on = [q('table[data-x-t="1"]'), q('tr[data-x-r="2"]'), q('td[data-x-c="3"]')];
      e.setBlockAttrAt(t.idx + 2, 'x-c', null, 1, 1);
      tpw.view.refresh();
      return [...on, q('[data-x-c]')];
    })()""")
    eq(out, [1, 1, 1, 0])


@test
def it_survives_an_html_export_and_import(ed):
    ed.open()
    at = mention(ed)
    ed.js("(at) => tpw.editor.setBlockAttr(at, at, 'x-id', '7', 1, 1)", at)
    out = ed.js("""(async () => {
      const io = await import('/src/export/doc-io.js');
      const { irToHtmlDocument } = await import('/src/export/html.js');
      const html = irToHtmlDocument(io.documentIR(tpw.view.index));
      io.importIR(tpw.view, [{ kind: 0, inlines: [{ text: 'gone', marks: 0 }] }], { replace: true });
      const between = document.querySelectorAll('#editor [data-x-mention]').length;
      io.importIR(tpw.view, io.importTextToIR('a.html', html), { replace: true });
      return [between, tpw.view.leaves[0].el.dataset.xId];
    })()""")
    eq(out, [0, '7'])
    eq(mentions(ed), [['SPAN', 'u1 "\U0001F600"', 'Treapwriter']])
    ed.js('tpw.view.undo()')
    eq(mentions(ed), [], 'one undo takes the import back')


@test
def copy_and_paste_keeps_a_mention(ed):
    ed.open()
    at = mention(ed)
    ed.select(at, at + 11)
    clip = "(() => { const e = new ClipboardEvent(%r, { clipboardData: window.dt ??= new DataTransfer(), bubbles: true, cancelable: true }); tpw.view.root.dispatchEvent(e); })()"
    ed.js(clip % 'copy')
    ed.caret('Treapwriter', None)
    ed.js(clip % 'paste')
    eq([m[2] for m in mentions(ed)], ['Treapwriter', 'Treapwriter'])


if __name__ == '__main__':
    run()
