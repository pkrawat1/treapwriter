"""Requirement 8: undo and redo put the selection back where it makes sense."""
from harness import test, eq, run


@test
def undo_restores_replaced_selection(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 7)
    ed.type('Dots')
    ed.press('Mod+z')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list')
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + 7}, 'undo re-selects the replaced text')
    eq(ed.dom_sel(), ed.sel())
    ed.press('Mod+Shift+z')
    eq(ed.sel(), {'anchor': r['start'] + 4, 'head': r['start'] + 4}, 'redo puts the caret after the new text')


@test
def undo_after_backspace_join(ed):
    ed.open()
    b = ed.leaf('Enter continues')
    ed.caret('Enter continues', 0)
    ed.press('Backspace')
    ed.press('Backspace')
    ed.press('Mod+z')
    ed.press('Mod+z')
    # The mock keeps block kinds out of its undo history.
    if ed.backend == 'wasm':
        eq(ed.leaf('Enter continues')['kind'], 9)
    eq(ed.sel()['head'], b['start'], 'the caret is back at the start of the restored block')


@test
def undo_mark_keeps_selection(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 7)
    ed.press('Mod+b')
    ed.caret('Numbered', 0)
    ed.press('Mod+z')
    eq(ed.js("document.querySelectorAll('#editor ul strong').length"), 0)
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + 7}, 'undoing a mark re-selects its range')


@test
def undo_paste_and_cut(ed):
    ed.open()
    r = ed.leaf('Bullets')
    ed.select(r['start'], r['start'] + 8)
    ed.js("""() => document.getElementById('editor').dispatchEvent(
      new ClipboardEvent('cut', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true }))""")
    ed.caret('Numbered', 0)
    ed.js("""() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'P1\\nP2 ');
      document.getElementById('editor').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    n = ed.leaf('P2 Numbered')
    ed.press('Mod+z')
    nb = ed.leaf('Numbered')
    eq(ed.sel(), {'anchor': nb['start'], 'head': nb['start']}, 'undoing a paste puts the caret where it was pasted')
    ed.press('Mod+z')
    eq(ed.leaf('Bullets')['text'], 'Bullets group into one list')
    eq(ed.sel(), {'anchor': r['start'], 'head': r['start'] + 8}, 'undoing a cut re-selects the cut text')
    ed.press('Mod+Shift+z')
    ed.press('Mod+Shift+z')
    eq(ed.sel()['head'], n['start'] + 3)


@test
def undo_coalesces_typing_like_the_core(ed):
    ed.open()
    ed.caret('Numbered', 0)
    ed.type('abc def')
    ed.press('Mod+z')
    eq(ed.leaf('Numbered')['text'], 'Numbered items count themselves', 'one undo removes the typed run')
    eq(ed.sel()['head'], ed.leaf('Numbered')['start'])


if __name__ == '__main__':
    run()
