"""One change to a lot at once: a long table that is pasted, and a whole report
that is made bold. The time is held to that of a smaller one, and work is
counted, so that other work on the machine does not fail these."""
from harness import test, eq, run

SETUP = r"""() => {
  const html = (rows) => `<table>${Array.from({ length: rows }, (_, r) => `<tr>${Array.from({ length: 8 }, (_, c) =>
    `<td><h3>r${r}</h3><p>c${c}</p><p><b>bold</b> <span style="color:red">red</span></p></td>`).join('')}</tr>`).join('')}</table>`;
  const paste = (text) => {
    const dt = new DataTransfer();
    dt.setData('text/html', text);
    tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  };
  const reset = (mode) => {
    tpw.editor.load('one\ntwo', 0);
    tpw.view.refresh();
    tpw.view.setMode(mode);
    tpw.view.focus();
    const { start, len } = tpw.view.index.firstLeaf();
    tpw.view.setSelection(start + len);
  };
  const time = (fn) => {
    const t = performance.now();
    fn();
    return performance.now() - t;
  };
  window.Big = { html, paste, reset, time };
}"""


def ready(ed):
    ed.open()
    ed.js(SETUP)


# Best of three each: a pause of the machine only ever makes one longer.
@test(backends=['wasm'])
def a_long_table_takes_as_long_for_each_row_as_a_short_one(ed):
    ready(ed)
    out = ed.js(r"""() => {
      const steps = {};
      const measure = (rows, mode) => {
        const v = tpw.view;
        const best = {};
        const note = (what, fn) => { best[what] = Math.min(best[what] ?? Infinity, Big.time(fn)); };
        for (let i = 0; i < 3; i++) {
          Big.reset(mode);
          const plain = tpw.editor.docHash();
          const html = Big.html(rows);
          note('paste', () => Big.paste(html));
          const pasted = tpw.editor.docHash();
          note('undo', () => v.undo());
          if (tpw.editor.docHash() !== plain) throw new Error('undo');
          note('redo', () => v.redo());
          if (tpw.editor.docHash() !== pasted) throw new Error('redo');
          if (mode === 'suggest') {
            note('accept', () => tpw.suggestions.acceptAll());
            v.undo();
            note('reject', () => tpw.suggestions.rejectAll());
            v.undo();
          }
          const { batch } = tpw.editor.collabSendable();
          Big.reset('edit');
          note('receive', () => v.applyRemote(batch, false));
        }
        return best;
      };
      for (const mode of ['edit', 'suggest']) {
        const [short, long] = [measure(100, mode), measure(400, mode)];
        for (const what in short) steps[`${mode} ${what}`] = [+short[what].toFixed(1), +long[what].toFixed(1)];
      }
      return steps;
    }""")
    # Four times the rows, both too long to be drawn whole. Where each cell
    # reads the whole table it is 16 times the work. What takes a few
    # milliseconds for the short one says little, so that counts as 15.
    slow = {k: v for k, v in out.items() if v[1] > 10 * max(v[0], 15)}
    assert not slow, (slow, out)
    return out


RICH = r"""() => {
  const words = 'The quick brown fox jumps over the lazy dog. ';
  Big.reset('edit');
  Big.paste(Array.from({ length: 100 }, (_, i) =>
    `<p>${i} ${words}<i>${words}</i>${words}<span style="color:red">red</span> ${words}<a href="https://a.example/">link <i>${i}</i></a> end</p>`).join(''));
  tpw.view.setMode('suggest');
  tpw.view.setSelection(0, tpw.editor.len());
}"""


@test
def a_format_suggested_over_a_line_is_drawn_as_one_piece(ed):
    ready(ed)
    ed.js(RICH)
    text = ed.texts()
    ed.press('Mod+b')
    eq(ed.texts(), text)
    drawn = "[...tpw.view.leaves[5].el.querySelectorAll('.tpw-sug-format')].map((n) => [n.parentNode.tagName, n.querySelectorAll('strong').length])"
    # The text before the link, the link, and the text after it.
    eq(ed.js(drawn), [['P', 5], ['A', 2], ['P', 1]])
    eq(ed.js("tpw.view.leaves[5].el.textContent === tpw.view.leaves[5].text"), True)
    # A place inside it is found from the page and from the model.
    row = ed.leaf(text[5])
    ed.select(row['start'] + 60, row['start'] + 70)
    eq(ed.dom_sel(), {'anchor': row['start'] + 60, 'head': row['start'] + 70})
    ed.js('tpw.suggestions.rejectAll()')
    eq(ed.js("document.querySelectorAll('#editor .tpw-sug-format, #editor strong').length"), 0)


# The block has the colour of the first one, for all its runs to share.
@test
def suggestions_of_two_people_in_a_line_have_their_own_colours(ed):
    ready(ed)
    out = ed.js(r"""() => {
      const v = tpw.view;
      Big.reset('edit');
      const { start } = v.index.firstLeaf();
      tpw.editor.setMarkAttr(start, start + 1, 'ins', 'sa:1:a', 1, 0);
      tpw.editor.setMarkAttr(start + 1, start + 2, 'ins', 'sb:2:a', 2, 0);
      v.refresh();
      const read = () => [...v.root.querySelectorAll('ins')].map((n) => getComputedStyle(n).getPropertyValue('--tpw-sug-color').trim());
      const both = read();
      tpw.editor.setMarkAttr(start, start + 1, 'ins', null, 1, 0);
      v.refresh();
      return [both, read()];
    }""")
    both, left = out
    eq(len(set(both)), 2)
    # The other one keeps its colour when the first is gone.
    eq(left, both[1:])


# The command, the view, the toolbar and the suggestions each look at the whole
# selection. Only the first look after a change has to go to the core.
@test(backends=['wasm'])
def a_document_is_read_from_the_core_once_for_each_change_to_it(ed):
    ready(ed)
    ed.js(RICH)
    ed.js(r"""() => {
      const type = Object.getPrototypeOf(tpw.editor);
      const { blocks } = type;
      window.reads = [];
      type.blocks = function (from, to) {
        if (to - from > 50) reads.push(this.contentSeq());
        return blocks.call(this, from, to);
      };
    }""")
    ed.press('Mod+b')
    ed.page.wait_for_timeout(300)
    reads = ed.js('reads')
    assert reads and len(reads) == len(set(reads)), reads
    assert len(reads) <= 3, reads
    return {'reads': len(reads)}


if __name__ == '__main__':
    run()
