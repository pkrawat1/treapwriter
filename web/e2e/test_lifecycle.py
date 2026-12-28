"""A view's switches and its end: read-only mode, plugins, destroy, and the
keymap on keyboard layouts other than the US one."""
from harness import test, eq, run, BASE
from test_collab import open_collab, place, leaf, wait_converged
from test_composition import cdp, comp, commit

EMOJI = 'Grüße \U0001F468‍\U0001F469‍\U0001F467 aus Köln'


def doc_hash(ed):
    return ed.js('tpw.editor.docHash()')


def rich_doc(ed):
    """The sample document with task items, a line of emoji and, on the core,
    a merged cell."""
    ed.open('sample=formatting')
    ed.caret('Treapwriter DOM view', None)
    ed.press('Enter')
    ed.type(EMOJI)
    if ed.backend == 'wasm':
        assert ed.js("""(() => {
          const v = tpw.view;
          const cell = v.leaves.find((r) => r.text === 'Name');
          return tpw.editor.tableMergeCells(cell.start, 0, 0, 1, 1, 1, Date.now());
        })()""") >= 0
        ed.js('tpw.view.refresh()')
        assert ed.js("!!document.querySelector('#editor td[colspan=\"2\"][rowspan=\"2\"], #editor th[colspan=\"2\"][rowspan=\"2\"]')"), 'the cells merged'


def key(ed, k, code, key_code, shift=False, alt=False, extra=''):
    """A keydown as another keyboard layout sends it, with Mod held."""
    return ed.js(f"""(a) => {{
      const e = new KeyboardEvent('keydown', {{
        key: a.k, code: a.code, keyCode: a.keyCode, shiftKey: a.shift, altKey: a.alt, bubbles: true, cancelable: true,
        [/Mac/.test(navigator.platform) ? 'metaKey' : 'ctrlKey']: true, {extra}
      }});
      tpw.view.root.dispatchEvent(e);
      return e.defaultPrevented;
    }}""", {'k': k, 'code': code, 'keyCode': key_code, 'shift': shift, 'alt': alt})


# --- read-only


@test
def read_only_refuses_every_edit(ed):
    rich_doc(ed)
    ed.js('tpw.view.setReadOnly(true)')
    eq(ed.js("[tpw.view.root.getAttribute('contenteditable'), tpw.view.root.getAttribute('aria-readonly'), tpw.view.readOnly]"),
       ['false', 'true', True])
    before = doc_hash(ed)
    ops = {
        'typing': lambda: ed.type('x'),
        'Enter': lambda: ed.press('Enter'),
        'Backspace': lambda: ed.press('Backspace'),
        'Delete': lambda: ed.press('Delete'),
        'cut': lambda: ed.press('Mod+x'),
        'bold key': lambda: ed.press('Mod+b'),
        'align key': lambda: ed.press('Mod+Shift+e'),
        'undo key': lambda: ed.press('Mod+z'),
        'toggleMark': lambda: ed.js('tpw.view.toggleMark(1)'),
        'setBlockKind': lambda: ed.js('tpw.view.setBlockKind(2)'),
        'insertTable': lambda: ed.js('tpw.view.insertTable(2, 2)'),
        'undo': lambda: eq(ed.js('tpw.view.undo()'), False),
        'redo': lambda: eq(ed.js('tpw.view.redo()'), False),
        'command': lambda: eq(ed.js("tpw.view.command((ctx, f) => { ctx.editor.applyEdit(f, f, 'x', 1, 0); return { anchor: f, head: f }; })"), False),
        'paste': lambda: ed.js("""(() => {
          const d = new DataTransfer(); d.setData('text/plain', 'pasted');
          tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
        })()"""),
        'beforeinput': lambda: ed.js("""tpw.view.root.dispatchEvent(
          new InputEvent('beforeinput', { inputType: 'insertText', data: 'x', bubbles: true, cancelable: true }))"""),
        'script changing the DOM': lambda: ed.js("(() => { document.querySelector('#editor h1').firstChild.data = 'broken'; })()"),
    }
    for name, op in ops.items():
        r = ed.leaf('Grüße')
        ed.select(r['start'] + 6, r['start'] + r['len'])
        op()
        ed.page.wait_for_timeout(20)
        eq(doc_hash(ed), before, name)
    eq(ed.js("document.querySelector('#editor h1').textContent"), 'Treapwriter DOM view', 'the DOM shows the model again')

    # Tables: the op, the keys over selected cells, and no menu or handle.
    role = ed.leaf('Role' if ed.backend == 'mock' else 'Notes')
    ed.select(role['start'], role['start'])
    eq(ed.js("tpw.view.tableOp('insertRow', 0, 0)"), None)
    assert ed.page.is_hidden('.tpw-table-toolbar'), 'no table bar'
    ed.js("""(() => {
      const c = tpw.editor.tableAt(tpw.view.sel.head).cells;
      tpw.view.cells.select(c[0].pos, c[c.length - 1].pos);
    })()""")
    for k in ['Backspace', 'Mod+x', 'y']:
        ed.press(k)
        eq(doc_hash(ed), before, f'{k} over cells')
    ed.page.click('#editor td >> nth=-1', button='right')
    assert ed.page.is_hidden('.tpw-table-menu'), 'no table menu'
    box = ed.page.locator('#editor table tr >> nth=-1').locator('td').first.bounding_box()
    ed.page.mouse.move(box['x'] + box['width'], box['y'] + box['height'] / 2)
    assert ed.page.is_hidden('.tpw-col-handle'), 'no resize handle'

    # The checkbox.
    task = ed.page.locator('#editor li[data-kind="14"]').first
    task.scroll_into_view_if_needed()
    task.click(position={'x': 8, 'y': 10})
    eq(doc_hash(ed), before, 'checkbox')

    ed.js('tpw.view.setReadOnly(false)')
    eq(ed.js("[tpw.view.root.getAttribute('contenteditable'), tpw.view.root.hasAttribute('aria-readonly'), tpw.view.root.hasAttribute('tabindex')]"),
       ['true', False, False])
    task.click(position={'x': 8, 'y': 10})
    assert doc_hash(ed) != before, 'the checkbox works again'
    ed.caret('Grüße', None)
    ed.type('!')
    eq(ed.leaf('Grüße')['text'], EMOJI + '!', 'typing works again')


@test
def read_only_still_selects_and_copies(ed):
    rich_doc(ed)
    ed.js('tpw.view.setReadOnly(true)')
    ed.js("document.addEventListener('copy', (e) => { window.copied = e.clipboardData.getData('text/plain'); })")
    r = ed.leaf('Grüße')
    ed.select(r['start'], r['start'] + r['len'])
    ed.press('Mod+c')
    eq(ed.js('window.copied'), EMOJI)
    # A click still gives the document the keyboard.
    ed.js('document.activeElement.blur()')
    ed.page.click('#editor h1')
    eq(ed.js("document.activeElement === tpw.view.root"), True)
    ed.press('Mod+a')
    s = ed.sel()
    assert s['head'] - s['anchor'] > 300, s
    # Tab goes on to the next control and does not get stuck.
    ed.press('Tab')
    eq(ed.js("document.activeElement === tpw.view.root"), False)
    # Finding works, replacing is put away.
    ed.press('Mod+f')
    ed.type('Köln')
    ed.page.wait_for_function("document.querySelector('.tpw-find-count').textContent === '1 of 1'")
    ed.press('Mod+h')
    assert ed.page.is_hidden('.tpw-find-replace'), 'no replace row'
    before = doc_hash(ed)
    eq(ed.js("(() => { tpw.find.replaceInput.value = 'x'; return [tpw.find.replaceCurrent(), tpw.find.replaceAll()]; })()"), [False, 0])
    eq(doc_hash(ed), before)


@test
def read_only_click_opens_a_link_in_a_new_tab(ed):
    ed.open('sample=formatting')
    ed.js("(() => { window.opened = []; window.open = (u) => { opened.push(u); return null; }; })()")
    a = ed.page.locator('#editor a[href]').first
    a.scroll_into_view_if_needed()
    a.click()
    eq(ed.js('window.opened.length'), 0, 'a plain click edits while the view is editable')
    ed.js('tpw.view.setReadOnly(true)')
    a.click()
    eq(ed.js('window.opened.length'), 1)
    assert '/dom.html' in ed.page.url, ed.page.url
    if ed.page.locator('.tpw-link-chip').is_visible():
        assert ed.page.is_hidden('.tpw-link-edit') and ed.page.is_hidden('.tpw-link-remove')
    ed.press('Mod+k')
    assert ed.page.is_hidden('.tpw-link-form')


@test
def read_only_disables_the_toolbar(ed):
    ed.open()
    ed.caret('Name', 1)
    ed.page.wait_for_selector('.tpw-table-toolbar:not([hidden])')
    ed.js('tpw.view.setReadOnly(true)')
    eq(ed.js("[...document.querySelectorAll('#format-toolbar .tpw-tb-group button, #format-toolbar select')].filter((b) => !b.disabled && !b.closest('.tpw-tb-palette')).map((b) => b.dataset.cmd)"), ['break'], 'the way to the outline')
    eq(ed.js("['undo-btn', 'redo-btn', 'table-btn', 'comment-btn'].map((id) => document.getElementById(id).disabled)"), [True] * 4)
    assert ed.page.is_hidden('.tpw-table-toolbar')
    ed.js('tpw.view.setReadOnly(false)')
    eq(ed.js("document.querySelector('[data-cmd=bold]').disabled"), False)
    assert ed.page.is_visible('.tpw-table-toolbar'), 'the caret is still in the table'


@test
def read_only_mid_composition_keeps_what_was_composed(ed):
    ed.open()
    ed.caret('Treapwriter DOM view', None)
    s = cdp(ed)
    comp(s, 'に')
    comp(s, 'にほ')
    ed.js('tpw.view.setReadOnly(true)')
    ed.page.wait_for_timeout(50)
    eq(ed.leaf('Treapwriter')['text'], 'Treapwriter DOM viewにほ')
    before = doc_hash(ed)
    commit(s, 'にほん')
    ed.page.wait_for_timeout(50)
    eq(doc_hash(ed), before)
    eq(ed.js("document.querySelector('#editor h1').textContent"), 'Treapwriter DOM viewにほ')


@test
def read_only_shows_peers_edits(ed):
    p = open_collab(ed.page, ed.backend, 'latency=20')
    p.evaluate("tpwc.clients.get('bob').view.setReadOnly(true)")
    place(p, 'bob', 'Each ', 0, 4)
    p.keyboard.type('zzz')
    place(p, 'alice', 'Each ', 0)
    p.keyboard.type('Hi \U0001F600. ')
    wait_converged(p)
    text = leaf(p, 'bob', 'Each ')['text']
    assert text.startswith('Hi \U0001F600. Each'), text
    assert 'Hi \U0001F600. Each' in p.inner_text('#bob-editor')
    sel = p.evaluate("tpwc.clients.get('bob').view.getSelection()")
    at = leaf(p, 'bob', 'Each ')['start'] + len('Hi  . ')
    eq(sel, {'anchor': at + 1, 'head': at + 5}, 'the selection moved with its text')


# --- plugins and destroy


MOUNT = """async (cycles) => {
  const load = (f) => import(`/src/${f}`);
  const [{ DomView }, { FormatToolbar }, { LinkUi }, { TableToolbar }, { FindBar }, { Comments }, { WordCount }, { attachExport }] =
    await Promise.all(['dom/dom-view.js', 'dom/toolbar.js', 'dom/link-ui.js', 'dom/table-ui.js', 'dom/find.js', 'dom/comments.js', 'dom/wordcount.js', 'export/index.js'].map(load));
  const box = document.createElement('div');
  box.innerHTML = '<div class="tpw-toolbar"><div class="bar"></div><button class="c"></button><button class="f"></button><input type="file" hidden><span class="n"></span></div><div class="page"><div class="root" aria-label="Second" tabindex="3"></div></div>';
  document.body.append(box);
  const q = (s) => box.querySelector(s);
  window.count = { init: 0, destroy: 0 };
  for (let i = 0; i < cycles; i++) {
    const editor = new tpw.editor.constructor();
    editor.load('one \\u{1F600}\\ntwo', 0);
    const view = new DomView(q('.root'), editor, {});
    const linkUi = new LinkUi(q('.page'));
    const adds = [linkUi, new FormatToolbar(q('.bar'), { linkUi }), new FindBar(), new Comments(), new WordCount(q('.n'))];
    adds[3].bindButton(q('.c'));
    for (const a of adds) a.attach(view);
    adds.push(new TableToolbar(view, q('.page')));
    adds.push(attachExport(() => view, q('.f'), q('input')));
    view.use({ name: 'probe', init: (v) => { if (v === view) count.init++; }, destroy: (v) => { if (v === view) count.destroy++; } });
    view.focus();
    view.insertTable(2, 2);
    view.toggleMark(1);
    // Whichever goes first, the view or its add-ons.
    if (i % 2) view.destroy();
    for (const a of adds) a.destroy();
    view.destroy();
    window.last = { view, editor, root: q('.root') };
  }
  window.box = box;
}"""


def listeners(ed, session, expr):
    obj = session.send('Runtime.evaluate', {'expression': expr})['result']['objectId']
    return len(session.send('DOMDebugger.getEventListeners', {'objectId': obj})['listeners'])


@test
def mounting_and_destroying_leaves_nothing_behind(ed):
    ed.open()
    # One cycle first: it loads the modules and adds the shared <style>s.
    ed.page.evaluate(MOUNT, 1)
    ed.js('box.remove()')
    s = cdp(ed)
    before = [listeners(ed, s, x) for x in ('document', 'window', 'document.body')]
    children = ed.js('document.body.childElementCount')
    ed.page.evaluate(MOUNT, 20)
    ed.page.wait_for_timeout(100)
    eq([listeners(ed, s, x) for x in ('document', 'window', 'document.body')], before)
    eq([listeners(ed, s, f"box.querySelector('{x}')") for x in ('.root', '.page', '.bar', '.tpw-toolbar', '.c', '.f', '.n')], [0] * 7)
    eq(ed.js('count'), {'init': 20, 'destroy': 20}, 'plugin.destroy ran once per view')
    eq(ed.js("box.querySelector('.root').getAttributeNames().sort()"), ['aria-label', 'class', 'tabindex'])
    eq(ed.js("[box.querySelector('.root').className, box.querySelector('.root').childNodes.length, box.querySelector('.root').tabIndex]"), ['root', 0, 3])
    eq(ed.js("[box.querySelector('.page').childElementCount, box.querySelector('.bar').childElementCount]"), [1, 0])
    ed.js('box.remove()')
    eq(ed.js('document.body.childElementCount'), children, 'nothing left in the page')


@test
def a_destroyed_view_does_nothing(ed):
    ed.open()
    ed.page.evaluate(MOUNT, 1)
    out = ed.js("""(() => {
      const { view: v, editor, root } = last;
      const before = editor.docHash();
      v.focus(); v.setSelection(1, 3); v.setCaret(2); v.selectAll(); v.refresh(); v.notifyChange(); v.setReadOnly(true); v.destroy();
      v.setBlockKind(1); v.insertTable(2, 2); v.applyUntracked((e) => e.load('gone', 0));
      const results = [v.toggleMark(1), v.undo(), v.redo(), v.canUndo(), v.canRedo(), v.activeMarks(), v.tableOp('insertRow'),
        v.tableAtSelection(), v.posToDom(1), v.command(() => { throw new Error('ran'); }), v.applyRemote(null, false, [4, 5])];
      let ran = 0;
      v.use({ init: () => ran++, destroy: () => ran++ })();
      return { results, ran, same: editor.docHash() === before, kids: root.childNodes.length, readOnly: v.readOnly };
    })()""")
    eq(out, {'results': [False, False, False, False, False, 0, None, None, None, False, [4, 5]], 'ran': 0, 'same': True, 'kids': 0, 'readOnly': False})


@test
def an_add_on_can_leave_a_live_view(ed):
    """Comments wrap applyRemote and refresh; taking them off must not cut
    off the find bar and word count, which listen there too."""
    ed.open()
    out = ed.js("""(() => {
      const v = tpw.view;
      let calls = 0;
      const { _scheduleDoc } = tpw.wordCount;
      tpw.wordCount._scheduleDoc = () => calls++;
      tpw.comments.destroy();
      tpw.comments.destroy();
      try { v.applyRemote(null, false); } catch { calls += 100; }
      v.refresh();
      tpw.wordCount._scheduleDoc = _scheduleDoc;
      const n = v._plugins.length;
      const off = v.use({ name: 'x', keymap: {} });
      off(); off();
      return { panels: document.querySelectorAll('.tpw-comments').length, wrapped: Object.hasOwn(v, 'applyRemote'), same: v._plugins.length === n };
    })()""")
    eq(out, {'panels': 0, 'wrapped': True, 'same': True})
    ed.caret('Treapwriter DOM view', None)
    ed.type(' one two')
    ed.page.wait_for_function("+document.getElementById('wordcount').dataset.words > 0")


# --- keymap


def kind_of(ed, text):
    return ed.leaf(text)['kind']


@test
def shortcuts_follow_the_key_not_the_us_symbol(ed):
    ed.open()
    p = 'This page edits'
    ed.caret(p, 3)
    # German: Shift+8 types '(' and Shift+7 '/'.
    assert key(ed, '(', 'Digit8', 56, shift=True)
    eq(kind_of(ed, p), 9, 'German Mod+Shift+8 is a bullet list')
    assert key(ed, '/', 'Digit7', 55, shift=True)
    eq(kind_of(ed, p), 10, 'German Mod+Shift+7 is a numbered list')
    # US and French (whose digits need Shift).
    key(ed, '*', 'Digit8', 56, shift=True)
    eq(kind_of(ed, p), 9)
    key(ed, '7', 'Digit7', 55, shift=True)
    eq(kind_of(ed, p), 10)
    key(ed, '7', 'Digit7', 55, shift=True)
    eq(kind_of(ed, p), 0)
    # Option changes the character on a Mac.
    assert key(ed, '™', 'Digit2', 50, alt=True)
    eq(kind_of(ed, p), 2, 'Mod+Alt+2 is Heading 2')
    key(ed, 'º', 'Digit0', 48, alt=True)
    eq(kind_of(ed, p), 0, 'Mod+Alt+0 is normal text')
    ed.press('Mod+Alt+3')
    eq(kind_of(ed, p), 3, 'the real key too')


@test
def shortcuts_work_on_a_cyrillic_layout(ed):
    ed.open()
    r = ed.leaf('This page edits')
    ed.select(r['start'], r['start'] + 4)
    assert key(ed, 'Ч', 'KeyX', 88, shift=True)
    eq(ed.js("document.querySelector('#editor s')?.textContent"), 'This', 'strikethrough')
    assert key(ed, 'у', 'KeyE', 69)
    eq(ed.js("tpw.view.index.leafAt(tpw.view.sel.head).attrs?.align ?? tpw.editor.blockAttrsAt?.(tpw.view.sel.head)?.align"), 'center')
    assert key(ed, 'я', 'KeyZ', 90)
    assert key(ed, 'н', 'KeyY', 89)
    assert key(ed, 'л', 'KeyK', 75)
    assert ed.page.is_visible('.tpw-link-form'), 'insert link'
    ed.press('Escape')
    assert key(ed, 'а', 'KeyF', 70)
    assert ed.page.is_visible('.tpw-find'), 'find'


@test
def a_latin_layout_keeps_its_own_letters(ed):
    """On Dvorak the C key is where I is on a US keyboard."""
    ed.open()
    r = ed.leaf('Treapwriter DOM view')
    ed.select(r['start'], r['start'] + 8)
    before = doc_hash(ed)
    eq(key(ed, 'c', 'KeyI', 67), False, 'Mod+C is left to the browser')
    eq(doc_hash(ed), before)
    key(ed, 'b', 'KeyN', 66)
    eq(ed.js("!!(tpw.view.activeMarks() & 1)"), True, 'Mod+B is bold')


@test
def plugins_can_go_before_the_built_in_keys(ed):
    ed.open()
    ed.js("""(() => {
      window.ran = [];
      const plugin = (name, key, take = true) => ({ name, keymap: { [key]: () => { ran.push(name); return take; } } });
      window.offs = [
        tpw.view.use(plugin('late', 'Mod-b')),
        tpw.view.use(plugin('high', 'Mod-b'), { priority: 'high' }),
        tpw.view.use(plugin('tab', 'Tab'), { priority: 'high' }),
        tpw.view.use(plugin('order', 'Alt-Shift-Mod-j', false), { priority: 'high' }),
      ];
    })()""")
    r = ed.leaf('Treapwriter DOM view')
    ed.select(r['start'], r['start'] + 8)
    before = doc_hash(ed)
    ed.press('Mod+b')
    eq(ed.js('ran'), ['high'])
    eq(doc_hash(ed), before, 'bold did not run')
    ed.press('Tab')
    ed.press('Mod+Alt+Shift+j')
    eq(ed.js('ran'), ['high', 'tab', 'order'])
    eq(doc_hash(ed), before)
    ed.js('offs.forEach((off) => off())')
    ed.press('Mod+b')
    eq(ed.js('ran.length'), 3, 'the disposers took the plugins out')
    assert doc_hash(ed) != before, 'and bold is back'


@test
def ctrl_is_its_own_modifier_on_a_mac(ed):
    ed.open()
    mac = ed.js("/Mac/.test(navigator.platform)")
    ed.js("""(() => { window.ran = [];
      tpw.view.use({ keymap: { 'Ctrl-m': () => ran.push('ctrl'), 'Mod-m': () => ran.push('mod'), m: () => ran.push('plain') } }, { priority: 'high' }); })()""")
    ed.caret('Treapwriter DOM view', 0)
    ed.press('Control+m')
    eq(ed.js('ran'), ['ctrl'] if mac else ['mod'])


@test
def the_built_in_keymaps_can_be_left_out(ed):
    ed.open()
    out = ed.page.evaluate("""async () => {
      const { DomView } = await import('/src/dom/dom-view.js');
      const box = document.createElement('div');
      document.body.prepend(box);
      const views = {};
      window.mountWith = (keymap) => {
        const root = document.createElement('div');
        box.replaceChildren(root);
        const editor = new tpw.editor.constructor();
        editor.load('hello', 0);
        window.v2 = new DomView(root, editor, { keymap });
        v2.focus();
        v2.selectAll();
      };
    }""")
    marks = 'v2.editor.marksAt(3)'
    for keymap, bold, heading in [('undefined', True, True), ('false', False, False), ("['formatting-keymap']", False, True)]:
        ed.js(f'mountWith({keymap})')
        ed.press('Mod+b')
        eq(ed.js(f'!!({marks} & 1)'), bold, f'bold with keymap {keymap}')
        ed.press('Mod+Alt+1')
        eq(ed.js('v2.activeBlockKind()'), 1 if heading else 0, f'heading with keymap {keymap}')
        ed.type('x')
        eq(ed.js('v2.leaves[0].text'), 'x', 'typing still works')
        ed.js('v2.destroy()')


COPY = """(() => {
  const d = new DataTransfer();
  tpw.view.root.dispatchEvent(new ClipboardEvent('copy', { clipboardData: d, bubbles: true, cancelable: true }));
  return d.getData('text/plain');
})()"""


@test
def a_click_in_a_read_only_selection_ends_it_where_it_was_made(ed):
    ed.open()
    r = ed.leaf('This page')
    ed.select(r['start'], r['start'] + 30)
    ed.js('tpw.view.setReadOnly(true)')
    x, y = ed.js("""(at) => {
      const { node, offset } = tpw.view.posToDom(at), range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const b = range.getBoundingClientRect();
      return [b.left + 1, b.top + b.height / 2];
    }""", r['start'] + 9)
    ed.page.mouse.click(x, y)
    ed.page.wait_for_function('tpw.view.getSelection().anchor === tpw.view.getSelection().head')
    eq(ed.sel(), {'anchor': r['start'] + 9, 'head': r['start'] + 9})
    eq(ed.js(COPY), '')
    ed.js('tpw.view.setReadOnly(false)')
    ed.type('X')
    eq(ed.texts()[1][:14], 'This page' + 'X' + r['text'][9:13])


@test
def typing_goes_on_after_unlocking_a_view_whose_page_dropped_the_selection(ed):
    ed.open()
    ed.caret('Type', 4)
    ed.js('tpw.view.setReadOnly(true); document.getSelection().removeAllRanges()')
    ed.page.wait_for_timeout(50)
    ed.js('tpw.view.setReadOnly(false)')
    ed.type('X')
    eq(ed.texts()[-1][:9], 'TypeX any')


@test
def a_read_only_selection_past_the_edge_takes_all_the_text_there(ed):
    ed.open()
    ed.js('tpw.view.setReadOnly(true)')
    r = ed.leaf('Bullets')
    first, last = ed.js('[tpw.view.index.firstLeaf().start, (() => { const l = tpw.view.index.lastLeaf(); return l.start + l.len; })()]')
    ed.js("""(at) => {
      tpw.view.focus();
      tpw.view.setCaret(at);
      const [a, b] = ['above', 'below'].map((t) => Object.assign(document.createElement('p'), { textContent: t }));
      tpw.view.root.before(a);
      tpw.view.root.after(b);
      window.outside = [a.firstChild, b.firstChild];
    }""", r['start'] + 3)
    for n, end in ((0, first), (1, last)):
        ed.js("""([n, at]) => {
          const { node, offset } = tpw.view.posToDom(at);
          document.getSelection().setBaseAndExtent(node, offset, window.outside[n], 2);
        }""", [n, r['start'] + 3])
        eq(ed.sel(), {'anchor': r['start'] + 3, 'head': end})
        ed.js("""([n, at]) => {
          const { node, offset } = tpw.view.posToDom(at);
          document.getSelection().setBaseAndExtent(window.outside[n], 2, node, offset);
        }""", [n, r['start'] + 3])
        eq(ed.sel(), {'anchor': end, 'head': r['start'] + 3})


if __name__ == '__main__':
    run()
