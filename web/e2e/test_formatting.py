"""Rich formatting in the DOM view: rendering of every mark and block
attribute, the toolbar, the shortcuts Word and Docs users expect, links,
checklists, nested lists and autoformat."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from harness import test, run, eq, MOD, BASE  # noqa: E402

BULLET, ORDERED, TASK, CODE = 9, 10, 14, 8
TB = '#format-toolbar'


def fresh(ed, lines):
    """Replaces the document with `lines` ([kind, text, attrs]) and puts the
    caret at the start of the first one."""
    ed.open()
    ed.js("""(lines) => {
      const e = tpw.editor;
      e.load(lines.map((l) => l[1]).join('\\n'), 0);
      const leaves = () => tpw.view.index.rowsBetween(0, e.blockCount()).filter((r) => r.leaf);
      const ls = leaves();
      lines.forEach(([kind, , attrs], i) => {
        const at = ls[i].start;
        if (kind) e.setBlockKind(at, at, kind, 0, 0);
        for (const [k, v] of Object.entries(attrs || {})) e.setBlockAttr(at, at, k, v, 0, 0);
      });
      tpw.view.refresh();
      tpw.view.focus();
      tpw.view.setCaret(leaves()[0].start);
    }""", [[l[0], l[1], l[2] if len(l) > 2 else {}] for l in lines])
    return ed


def attrs(ed, n):
    return ed.js('(n) => tpw.view.index.rowsBetween(0, tpw.editor.blockCount()).filter((r) => r.leaf)[n].attrs', n)


def kinds(ed):
    return [k for k, _, _ in ed.leaves()]


def spans(ed, n):
    """[text, marks, valued marks] runs of leaf n."""
    return ed.js("""(n) => {
      const r = tpw.view.index.rowsBetween(0, tpw.editor.blockCount()).filter((r) => r.leaf)[n];
      const out = [];
      let pos = 0;
      for (const [len, , marks, a] of r.spans) {
        if (pos >= r.text.length) break;
        out.push([r.text.slice(pos, pos + len), marks, a || {}]);
        pos += len;
      }
      return out;
    }""", n)


def pressed(ed, cmd):
    return ed.js('(c) => document.querySelector(`#format-toolbar [data-cmd="${c}"]`).getAttribute("aria-pressed")', cmd)


def click_tb(ed, cmd):
    button = ed.page.locator(f'{TB} [data-cmd="{cmd}"]')
    if not button.is_visible():  # behind the overflow button
        ed.page.click(f'{TB} [data-cmd="more"]')
    button.click()


def set_mark_attr(ed, start, end, key, value):
    ed.js('(a) => { tpw.editor.setMarkAttr(a.s, a.e, a.k, a.v, 2, 0); tpw.view.refresh(); }',
          {'s': start, 'e': end, 'k': key, 'v': value})


@test
def renders_every_mark_and_sanitises_peer_values(ed):
    fresh(ed, [[0, 'abcdefghijklmn']])
    s = ed.leaf('abc')['start']
    ed.js("""(s) => {
      const e = tpw.editor;
      e.toggleMark(s, s + 2, 16, true, 2, 0);
      e.toggleMark(s + 2, s + 3, 32, true, 2, 0);
      e.toggleMark(s + 3, s + 4, 64, true, 2, 0);
      tpw.view.refresh();
    }""", s)
    set_mark_attr(ed, s + 4, s + 6, 'link', 'https://example.com/a')
    set_mark_attr(ed, s + 6, s + 8, 'color', '#cc0000')
    set_mark_attr(ed, s + 8, s + 10, 'highlight', 'yellow')
    # Values a peer can deliver that pass the core's checks but must not
    # reach the DOM as they are.
    set_mark_attr(ed, s + 10, s + 12, 'color', 'expression(alert(1))')
    set_mark_attr(ed, s + 12, s + 14, 'link', 'file:///etc/passwd')
    got = ed.js("""(() => {
      const root = document.getElementById('editor');
      const q = (sel) => [...root.querySelectorAll(sel)].map((n) => n.textContent);
      const styled = [...root.querySelectorAll('span[style]')].map((n) => [n.textContent, n.style.color, n.style.backgroundColor]);
      const links = [...root.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.className]);
      return { s: q('s'), sub: q('sub'), sup: q('sup'), styled, links };
    })()""")
    eq(got['s'], ['ab'])
    eq(got['sub'], ['c'])
    eq(got['sup'], ['d'])
    eq(got['links'], [['ef', 'https://example.com/a', ''], ['mn', None, 'tpw-link-inert']])
    eq(got['styled'], [['gh', 'rgb(204, 0, 0)', ''], ['ij', '', 'yellow']], 'expression() renders unstyled')


@test
def toolbar_marks_reflect_and_toggle(ed):
    fresh(ed, [[0, 'hello world']])
    s = ed.leaf('hello')['start']
    ed.select(s, s + 5)
    click_tb(ed, 'bold')
    click_tb(ed, 'strike')
    eq(spans(ed, 0)[0][:2], ['hello', 1 | 16])
    eq(pressed(ed, 'bold'), 'true')
    eq(ed.js('document.activeElement.id'), 'editor', 'focus stays in the document')
    ed.select(s + 7, s + 7)
    ed.page.wait_for_timeout(50)
    eq(pressed(ed, 'bold'), 'false')
    ed.select(s + 2, s + 2)
    ed.page.wait_for_timeout(50)
    eq(pressed(ed, 'strike'), 'true')
    # Shortcuts: strike, then superscript and subscript replace each other.
    ed.select(s + 6, s + 11)
    ed.press('Mod+Shift+x')
    ed.press('Mod+.')
    eq(spans(ed, 0)[-1][:2], ['world', 16 | 64])
    ed.press('Mod+,')
    eq(spans(ed, 0)[-1][:2], ['world', 16 | 32])
    eq(pressed(ed, 'sub'), 'true')
    eq(pressed(ed, 'sup'), 'false')
    # At a caret the button arms the mark for the next typed text.
    ed.caret('hello', 5)
    click_tb(ed, 'italic')
    eq(pressed(ed, 'italic'), 'true')
    ed.type('Z')
    eq(spans(ed, 0)[1][:2], ['Z', 1 | 16 | 2])
    # The demo keeps its earlier ids on the new controls.
    ed.select(s, s + 5)
    ed.page.click('#mark-u')
    eq(spans(ed, 0)[0][:2], ['hello', 1 | 16 | 4])
    ed.page.select_option('#block-select', '9')
    eq(kinds(ed), [BULLET])


@test
def style_select_sets_and_shows_the_block_style(ed):
    fresh(ed, [[0, 'Title'], [0, 'body text']])
    ed.caret('Title', 2)
    ed.page.select_option(f'{TB} [data-cmd="style"]', '2')
    eq(kinds(ed), [2, 0])
    eq(ed.js('document.activeElement.id'), 'editor')
    ed.caret('body', 1)
    ed.page.wait_for_timeout(50)
    eq(ed.js(f'document.querySelector(\'{TB} [data-cmd="style"]\').value'), '0')
    ed.caret('Title', 1)
    ed.page.wait_for_timeout(50)
    eq(ed.js(f'document.querySelector(\'{TB} [data-cmd="style"]\').value'), '2')
    ed.page.select_option(f'{TB} [data-cmd="style"]', '8')
    eq(kinds(ed), [CODE, 0])


@test
def alignment_by_shortcut_and_button(ed):
    fresh(ed, [[0, 'one'], [0, 'two']])
    ed.caret('one', 1)
    ed.press('Mod+e')
    eq(attrs(ed, 0), {'align': 'center'})
    eq(ed.js("getComputedStyle(document.querySelector('#editor p')).textAlign"), 'center')
    eq(pressed(ed, 'align-center'), 'true')
    ed.press('Mod+Shift+r')
    eq(attrs(ed, 0), {'align': 'right'})
    ed.press('Mod+l')
    eq(attrs(ed, 0), {}, 'left is the default, stored as nothing')
    s = ed.leaf('one')['start']
    ed.select(s, ed.leaf('two')['start'] + 1)
    click_tb(ed, 'align-justify')
    eq([attrs(ed, 0), attrs(ed, 1)], [{'align': 'justify'}, {'align': 'justify'}])
    eq(pressed(ed, 'align-justify'), 'true')


def list_shape(ed):
    """The rendered list tree as nested [tag, level, [items]] where an item is
    its text, or a nested list for a wrapper item; numbered items as
    'value:text'."""
    return ed.js("""(() => {
      const walk = (list) => [list.nodeName, Number(list.dataset.level), [...list.children].map((li) => {
        if (li.classList.contains('tpw-nest')) return [...li.children].map(walk);
        return list.nodeName === 'OL' ? `${li.value}:${li.textContent}` : li.textContent;
      })];
      return [...document.getElementById('editor').children].filter((n) => /^(UL|OL)$/.test(n.nodeName)).map(walk);
    })()""")


@test
def tab_nests_list_items_with_numbering_per_level(ed):
    fresh(ed, [[0, 'a'], [0, 'b'], [0, 'c'], [0, 'd']])
    ed.select(ed.leaf('a')['start'], ed.leaf('d')['start'] + 1)
    ed.press('Mod+Shift+7')
    eq(kinds(ed), [ORDERED] * 4)
    ed.caret('b', 1)
    ed.press('Tab')
    ed.caret('c', 0)
    ed.press('Tab')
    eq(ed.js('document.activeElement.id'), 'editor', 'Tab keeps focus in the editor')
    eq([attrs(ed, i).get('indent') for i in range(4)], [None, '1', '1', None])
    eq(list_shape(ed), [['OL', 0, ['1:a', [['OL', 1, ['1:b', '2:c']]], '2:d']]])
    ed.press('Tab')
    eq(list_shape(ed), [['OL', 0, ['1:a', [['OL', 1, ['1:b', [['OL', 2, ['1:c']]]]]], '2:d']]])
    eq(ed.js("getComputedStyle(document.querySelector('#editor ol[data-level=\"1\"]')).listStyleType"), 'lower-alpha')
    ed.press('Shift+Tab')
    ed.press('Shift+Tab')
    ed.press('Shift+Tab')
    eq(attrs(ed, 2).get('indent'), None, 'Shift-Tab at the first level does nothing more')
    eq(kinds(ed)[2], ORDERED)
    # Mixed kinds nest too.
    ed.caret('b', 0)
    ed.press('Mod+Shift+8')
    eq(list_shape(ed), [['OL', 0, ['1:a', [['UL', 1, ['b']]], '2:c', '3:d']]])


@test
def enter_and_backspace_walk_out_of_nested_lists(ed):
    fresh(ed, [[BULLET, 'top'], [BULLET, 'deep', {'indent': '2'}]])
    ed.caret('deep', None)
    ed.press('Enter')
    eq(ed.leaves()[2][:2], [BULLET, ''])
    eq(attrs(ed, 2).get('indent'), '2', 'Enter keeps the level')
    ed.press('Enter')
    eq(attrs(ed, 2).get('indent'), '1', 'Enter on an empty nested item lifts it a level')
    ed.press('Enter')
    ed.press('Enter')
    eq(ed.leaves()[2][0], 0, 'then leaves the list')
    ed.caret('deep', 0)
    ed.press('Backspace')
    eq([kinds(ed)[1], attrs(ed, 1).get('indent')], [BULLET, '1'])
    ed.press('Backspace')
    ed.press('Backspace')
    eq([kinds(ed)[1], attrs(ed, 1).get('indent')], [0, None])
    eq(ed.texts()[:2], ['top', 'deep'])


@test
def checklist_box_toggles_without_moving_the_caret(ed):
    fresh(ed, [[0, 'buy milk'], [0, 'after']])
    ed.caret('buy', 3)
    ed.press('Mod+Shift+9')
    eq(kinds(ed)[0], TASK)
    eq(pressed(ed, 'list-task'), 'true')
    before = ed.sel()
    box = ed.js("(() => { const r = document.querySelector('#editor li[data-kind=\"14\"]').getBoundingClientRect(); return [r.left, r.top]; })()")
    ed.page.mouse.click(box[0] + 8, box[1] + 10)
    eq(attrs(ed, 0).get('checked'), 'true')
    eq(ed.js("document.querySelector('#editor li[data-kind=\"14\"]').dataset.checked"), 'true')
    eq(ed.sel(), before, 'the caret stays put')
    ed.page.mouse.click(box[0] + 8, box[1] + 10)
    eq(attrs(ed, 0).get('checked'), None)
    ed.press('Mod+Enter')
    eq(attrs(ed, 0).get('checked'), 'true')
    ed.press('Mod+z')
    eq(attrs(ed, 0).get('checked'), None)
    # A click on the text itself only places the caret.
    text = ed.js("(() => { const r = document.querySelector('#editor li[data-kind=\"14\"]').getBoundingClientRect(); return [r.left + 60, r.top + 10]; })()")
    ed.page.mouse.click(text[0], text[1])
    eq(attrs(ed, 0).get('checked'), None)


@test
def toolbar_list_and_indent_buttons(ed):
    fresh(ed, [[0, 'one'], [0, 'two']])
    ed.caret('two', 1)
    click_tb(ed, 'list-bullet')
    eq(kinds(ed), [0, BULLET])
    eq(ed.js(f'document.querySelector(\'{TB} [data-cmd="outdent"]\').disabled'), True)
    click_tb(ed, 'indent')
    eq(attrs(ed, 1).get('indent'), '1')
    eq(ed.js(f'document.querySelector(\'{TB} [data-cmd="outdent"]\').disabled'), False)
    click_tb(ed, 'outdent')
    eq(attrs(ed, 1).get('indent'), None)
    click_tb(ed, 'list-bullet')
    eq(kinds(ed), [0, 0], 'pressing it again removes the list')
    # Paragraphs indent with a margin, as Docs' indent buttons do.
    ed.caret('one', 0)
    ed.press('Mod+BracketRight')
    eq(attrs(ed, 0).get('indent'), '1')
    eq(ed.js("getComputedStyle(document.querySelector('#editor p')).marginLeft"), '32px')
    ed.press('Mod+BracketLeft')
    eq(attrs(ed, 0).get('indent'), None)


@test
def link_popover_adds_edits_and_removes(ed):
    fresh(ed, [[0, 'go to docs now']])
    s = ed.leaf('go')['start']
    ed.select(s + 6, s + 10)
    ed.press('Mod+k')
    eq(ed.js("document.activeElement.className"), 'tpw-link-url')
    eq(ed.js("document.querySelector('.tpw-link-text').hidden"), True, 'no text box over a selection')
    ed.type('javascript:alert(1)')
    ed.press('Enter')
    eq(ed.js("document.activeElement.getAttribute('aria-invalid')"), 'true', 'unsafe address refused')
    ed.press('Mod+a')
    ed.type('example.com')
    ed.press('Enter')
    eq(spans(ed, 0)[1], ['docs', 0, {'link': 'https://example.com'}])
    eq(ed.js("document.querySelector('#editor a').getAttribute('href')"), 'https://example.com')
    eq(ed.js('document.activeElement.id'), 'editor')
    eq(ed.sel(), {'anchor': s + 6, 'head': s + 10})
    # The chip follows a caret inside the link.
    ed.select(s + 8, s + 8)
    ed.page.wait_for_timeout(50)
    eq(ed.js("!document.querySelector('.tpw-link-pop').hidden && !document.querySelector('.tpw-link-chip').hidden"), True)
    eq(ed.js("document.querySelector('.tpw-link-open').getAttribute('href')"), 'https://example.com')
    eq(pressed(ed, 'link'), 'true')
    ed.page.click('.tpw-link-edit')
    ed.press('Mod+a')
    ed.type('https://example.org/x')
    ed.press('Enter')
    eq(spans(ed, 0)[1], ['docs', 0, {'link': 'https://example.org/x'}])
    ed.select(s + 8, s + 8)
    ed.page.wait_for_timeout(50)
    ed.page.click('.tpw-link-remove')
    eq(len(spans(ed, 0)), 1)
    eq(ed.js("document.querySelector('.tpw-link-pop').hidden"), True)
    # At a caret with no link, the form inserts linked text.
    ed.caret('go', None)
    ed.press('Mod+k')
    ed.page.fill('.tpw-link-text', 'site')
    ed.page.fill('.tpw-link-url', 'https://a.org')
    ed.page.press('.tpw-link-url', 'Enter')
    eq(ed.texts()[0], 'go to docs nowsite')
    eq(spans(ed, 0)[-1], ['site', 0, {'link': 'https://a.org'}])
    # Typing straight after a link stays plain.
    ed.type('!')
    eq(spans(ed, 0)[-1][:3], ['!', 0, {}])
    # Escape closes the form and gives focus back.
    ed.press('Mod+k')
    ed.press('Escape')
    eq(ed.js('document.activeElement.id'), 'editor')


@test
def mod_click_opens_a_link_in_a_new_tab(ed):
    fresh(ed, [[0, 'open this link']])
    s = ed.leaf('open')['start']
    target = f'{BASE}/dom.html?opened=1'
    set_mark_attr(ed, s + 10, s + 14, 'link', target)
    with ed.page.context.expect_page() as info:
        ed.page.click('#editor a', modifiers=[MOD])
    info.value.wait_for_url(target, timeout=5000)
    eq(info.value.url, target)
    # A plain click only places the caret.
    pages = len(ed.page.context.pages)
    ed.page.click('#editor a')
    ed.page.wait_for_timeout(100)
    eq(len(ed.page.context.pages), pages)


@test
def colour_and_highlight_pickers(ed):
    fresh(ed, [[0, 'plain words here']])
    s = ed.leaf('plain')['start']
    ed.select(s + 6, s + 11)
    click_tb(ed, 'color')
    eq(ed.js(f"document.querySelector('{TB} .tpw-tb-palette').hidden"), False)
    ed.page.click(f'{TB} .tpw-swatch[data-value="#cc0000"]')
    eq(spans(ed, 0)[1], ['words', 0, {'color': '#cc0000'}])
    eq(ed.js(f"document.querySelectorAll('{TB} .tpw-tb-palette:not([hidden])').length"), 0, 'palette closes')
    eq(ed.js(f'document.querySelector(\'{TB} [data-cmd="color"]\').dataset.current'), '#cc0000')
    click_tb(ed, 'highlight')
    ed.page.click(f'{TB} [data-cmd="highlight"] + .tpw-tb-palette .tpw-swatch[data-value="#ffff00"]')
    eq(spans(ed, 0)[1][2], {'color': '#cc0000', 'highlight': '#ffff00'})
    click_tb(ed, 'highlight')
    ed.page.click(f'{TB} [data-cmd="highlight"] + .tpw-tb-palette .tpw-swatch-none')
    eq(spans(ed, 0)[1][2], {'color': '#cc0000'})
    # Picked at a caret, the colour applies to what is typed next.
    ed.caret('plain', 5)
    click_tb(ed, 'color')
    ed.page.click(f'{TB} .tpw-swatch[data-value="#1155cc"]')
    ed.type('XY')
    eq(spans(ed, 0)[1], ['XY', 0, {'color': '#1155cc'}])
    eq(ed.js("[...document.querySelectorAll('#editor span[style]')].map((n) => n.textContent)"), ['XY', 'words'])
    # Escape closes an open palette.
    click_tb(ed, 'color')
    ed.press('Escape')
    ed.page.mouse.click(5, 300)
    eq(ed.js(f"document.querySelectorAll('{TB} .tpw-tb-palette:not([hidden])').length"), 0)


@test
def font_and_size_selects(ed):
    fresh(ed, [[0, 'small big text']])
    s = ed.leaf('small')['start']
    ed.select(s + 6, s + 9)
    ed.page.select_option(f'{TB} [data-cmd="size"]', '18pt')
    ed.page.select_option(f'{TB} [data-cmd="font"]', 'Georgia')
    eq(spans(ed, 0)[1], ['big', 0, {'font': 'Georgia', 'size': '18pt'}])
    eq(ed.js("(() => { const n = document.querySelector('#editor span[style]'); return [n.textContent, n.style.fontSize, n.style.fontFamily]; })()"),
       ['big', '18pt', 'Georgia'])
    eq(ed.js('document.activeElement.id'), 'editor')
    # A size from elsewhere that the list lacks is still shown.
    set_mark_attr(ed, s, s + 5, 'size', '13pt')
    ed.select(s + 1, s + 1)
    ed.page.wait_for_timeout(50)
    eq(ed.js(f'document.querySelector(\'{TB} [data-cmd="size"]\').value'), '13pt')
    ed.select(s + 7, s + 7)
    ed.page.wait_for_timeout(50)
    eq(ed.js(f'document.querySelector(\'{TB} [data-cmd="size"]\').value'), '18pt')
    ed.select(s + 6, s + 9)
    ed.page.select_option(f'{TB} [data-cmd="size"]', '')
    eq(spans(ed, 0)[2], ['big', 0, {'font': 'Georgia'}])


@test
def clear_formatting_keeps_links(ed):
    fresh(ed, [[0, 'all of this text']])
    s = ed.leaf('all')['start']
    ed.js('(s) => { tpw.editor.toggleMark(s, s + 6, 1, true, 2, 0); tpw.editor.toggleMark(s + 2, s + 11, 16, true, 2, 0); }', s)
    set_mark_attr(ed, s, s + 16, 'color', '#cc0000')
    set_mark_attr(ed, s + 12, s + 16, 'link', 'https://x.org')
    ed.select(s, s + 16)
    ed.press('Mod+Backslash')
    eq(spans(ed, 0), [['all of this ', 0, {}], ['text', 0, {'link': 'https://x.org'}]])
    ed.press('Mod+z')
    eq(spans(ed, 0)[0][1], 1, 'one undo brings it all back')
    eq(spans(ed, 0)[0][2], {'color': '#cc0000'})
    click_tb(ed, 'clear')
    eq(spans(ed, 0)[0][:2], ['all of this ', 0])


@test
def the_zoom_keys_stay_the_browsers(ed):
    """Word has sub- and superscript on Ctrl+= and Ctrl+Shift+=, with which a
    reader enlarges the page. Docs' Mod+, and Mod+. do it here."""
    fresh(ed, [[0, 'H2O']])
    s = ed.leaf('H2O')['start']
    ed.select(s + 1, s + 2)
    taken = ed.js("""(mac) => [['=', 'Equal', false], ['+', 'Equal', true], ['-', 'Minus', false], ['0', 'Digit0', false]].map(([key, code, shiftKey]) => !document
      .getElementById('editor').dispatchEvent(new KeyboardEvent('keydown', { key, code, shiftKey, ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true })))""", MOD == 'Meta')
    eq(taken, [False] * 4)
    eq(spans(ed, 0), [['H2O', 0, {}]])
    ed.press('Mod+,')
    eq(spans(ed, 0)[1][1], 32)


@test
def the_size_keys_step_each_run_through_the_list(ed):
    fresh(ed, [[0, 'small plain large'], [1, 'Heading'], [0, 'tail']])
    a = ed.leaf('small')['start']
    set_mark_attr(ed, a, a + 5, 'size', '8pt')
    set_mark_attr(ed, a + 12, a + 17, 'size', '20px')
    before = [spans(ed, n) for n in range(3)]
    base = ed.js("parseFloat(getComputedStyle(document.querySelector('#editor p')).fontSize) * 0.75")
    sizes = [8, 9, 10, 11, 12, 14, 18, 24, 30, 36]
    title = ed.js("parseFloat(getComputedStyle(document.querySelector('#editor h1')).fontSize) * 0.75")
    up = lambda n: f'{next(s for s in sizes if s > n + 0.01)}pt'
    ed.select(a, ed.leaf('Heading')['start'] + 7)
    ed.press('Mod+Shift+>')
    got = [[(t.strip(), s.get('size')) for t, _, s in spans(ed, n) if t.strip()] for n in range(3)]
    eq(got, [[('small', '9pt'), ('plain', up(base)), ('large', '18pt')], [('Heading', up(title))], [('tail', None)]])
    ed.press('Mod+z')
    eq([spans(ed, n) for n in range(3)], before, 'one undo')
    ed.press('Mod+Shift+<')
    eq([s.get('size') for _, _, s in spans(ed, 0)][::2], ['8pt', '14pt'], 'the smallest stays')
    tail = ed.leaf('tail')['start'] + 4
    ed.select(tail, tail)
    ed.press('Mod+Shift+>')
    ed.press('Mod+Shift+>')
    ed.type('!')
    eq(spans(ed, 2)[1], ['!', 0, {'size': up(float(up(base)[:-2]))}], 'at the caret it waits for the next letter')


@test
def markdown_autoformat_on_typing(ed):
    cases = [
        ('* ', BULLET, None), ('- ', BULLET, None), ('1. ', ORDERED, None), ('[] ', TASK, None),
        ('[x] ', TASK, 'true'), ('# ', 1, None), ('### ', 3, None), ('> ', 7, None),
    ]
    fresh(ed, [[0, '']])
    for prefix, kind, checked in cases:
        ed.js('tpw.view.setCaret(tpw.view.index.lastLeaf().start)')
        ed.type(prefix)
        last = ed.leaves()[-1]
        eq(last[:2], [kind, ''], f'{prefix!r}')
        n = len(ed.leaves()) - 1
        eq(attrs(ed, n).get('checked'), checked, f'{prefix!r} checked')
        ed.type('x')
        ed.js('''(() => {
          const l = tpw.view.index.lastLeaf();
          tpw.editor.applyEdit(l.start + l.len, l.start + l.len, '\\n', 1, 0);
          const n = tpw.view.index.lastLeaf();
          tpw.editor.setBlockKind(n.start, n.start, 0, 1, 0);
          tpw.view.refresh();
        })()''')
    # Inside code the prefix is content.
    fresh(ed, [[CODE, '']])
    ed.type('- x')
    eq(ed.leaves()[0][:2], [CODE, '- x'])


@test
def urls_link_themselves_on_space_and_enter(ed):
    fresh(ed, [[0, '']])
    ed.type('see https://example.com/a. next')
    eq(spans(ed, 0), [['see ', 0, {}], ['https://example.com/a', 0, {'link': 'https://example.com/a'}], ['. next', 0, {}]])
    ed.type(' www.treapwriter.dev')
    ed.press('Enter')
    eq(spans(ed, 0)[-1], ['www.treapwriter.dev', 0, {'link': 'https://www.treapwriter.dev'}])
    eq(len(ed.leaves()), 2)
    # Undo right after an autolink keeps the text and drops the link.
    fresh(ed, [[0, '']])
    ed.type('go https://a.org ')
    eq(spans(ed, 0)[1][2], {'link': 'https://a.org'})
    ed.press('Mod+z')
    eq(ed.texts()[0], 'go https://a.org ')
    eq(len(spans(ed, 0)), 1)


@test
def tab_outside_lists_inserts_a_tab_and_keeps_focus(ed):
    # Word and Docs insert a tab character in a paragraph; focus never
    # leaves the document.
    fresh(ed, [[0, 'ab']])
    ed.caret('ab', 1)
    ed.press('Tab')
    eq(ed.texts()[0], 'a\tb')
    eq(ed.js('document.activeElement.id'), 'editor')
    ed.press('Shift+Tab')
    eq(ed.texts()[0], 'a\tb', 'Shift-Tab outside a list changes nothing')
    eq(ed.js('document.activeElement.id'), 'editor')


@test
def a_mark_turned_off_after_an_autoformat_stays_off_through_backspace(ed):
    """What the user picks lasts through Backspace; what autoformat arms
    does not, and it must not be taken for the pick that comes later."""
    for autoformat in (False, True):
        fresh(ed, [[0, 'one', {}], [0, 'two bold', {}]])
        r = ed.leaf('two')
        ed.select(r['start'] + 4, r['start'] + 8)
        ed.press('Mod+b')
        if autoformat:
            ed.caret('one', None)
            ed.type(' **q**')
        r = ed.leaf('two')
        ed.select(r['start'] + 8, r['start'] + 8)
        ed.page.wait_for_timeout(30)
        ed.press('Mod+b')
        ed.press('Backspace')
        ed.type('Z')
        eq(ed.js("document.querySelectorAll('#editor > p')[1].innerHTML"), 'two <strong>bol</strong>Z', str(autoformat))


@test(backends=['wasm'])
def undo_right_after_autoformat_restores_the_typed_prefix(ed):
    # The mock does not record kind changes in its undo history.
    fresh(ed, [[0, '']])
    ed.type('[] ')
    eq(ed.leaves()[0][:2], [TASK, ''])
    ed.press('Mod+z')
    eq(ed.leaves()[0][:2], [0, '[] '])
    ed.press('Mod+Shift+z')
    eq(ed.leaves()[0][:2], [TASK, ''])


@test
def toolbar_is_reachable_from_the_keyboard(ed):
    fresh(ed, [[0, 'some text']])
    s = ed.leaf('some')['start']
    ed.select(s, s + 4)
    ed.press('Alt+F10')
    eq(ed.js('document.activeElement.dataset.cmd'), 'style')
    ed.press('Tab')
    ed.press('Tab')
    ed.press('Tab')
    eq(ed.js('document.activeElement.dataset.cmd'), 'bold')
    ed.press('ArrowRight')
    eq(ed.js('document.activeElement.dataset.cmd'), 'italic')
    ed.press('Enter')
    eq(spans(ed, 0)[0][:2], ['some', 2])
    eq(ed.js('document.activeElement.id'), 'editor', 'a pressed control hands focus back')
    eq(ed.sel(), {'anchor': s, 'head': s + 4})
    ed.press('Alt+F10')
    ed.press('Escape')
    eq(ed.js('document.activeElement.id'), 'editor')


def bold(ed, start, end):
    ed.js('([s, e]) => { tpw.editor.toggleMark(s, e, 1, true, 2, 0); tpw.view.refresh(); }', [start, end])


def looks(ed, n):
    """spans() with neighbours that look the same joined, whoever wrote them."""
    out = []
    for text, marks, a in spans(ed, n):
        if out and out[-1][1:] == [marks, a]:
            out[-1][0] += text
        else:
            out.append([text, marks, a])
    return out


def word_box(ed, selector):
    return ed.js("""(sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    }""", selector)


@test
def typing_over_a_word_keeps_its_formatting(ed):
    fresh(ed, [[0, 'some bold text']])
    s = ed.leaf('some')['start']
    bold(ed, s + 5, s + 9)
    set_mark_attr(ed, s + 5, s + 9, 'color', '#cc0000')
    before = looks(ed, 0)
    ed.page.mouse.dblclick(*word_box(ed, '#editor strong'))
    ed.type('new')
    red = {'color': '#cc0000'}
    eq(looks(ed, 0), [['some ', 0, {}], ['new', 1, red], [' text', 0, {}]])
    ed.press('Mod+z')
    eq(looks(ed, 0), before)
    # Spellcheck's replacement.
    ed.js("""() => {
      const text = document.querySelector('#editor strong').firstChild;
      const range = new StaticRange({ startContainer: text, startOffset: 0, endContainer: text, endOffset: 4 });
      text.parentNode.dispatchEvent(new InputEvent('beforeinput',
        { inputType: 'insertReplacementText', data: 'bald', targetRanges: [range], bubbles: true, cancelable: true }));
    }""")
    eq(looks(ed, 0)[1], ['bald', 1, red])
    ed.press('Mod+z')
    # A plain word after a bold one stays plain.
    ed.select(s + 9, s + 14)
    ed.type(' more')
    eq(looks(ed, 0), [['some ', 0, {}], ['bold', 1, red], [' more', 0, {}]])


@test
def typing_over_a_link_keeps_the_link(ed):
    fresh(ed, [[0, 'see docs now']])
    s = ed.leaf('see')['start']
    link = {'link': 'https://a.org'}
    set_mark_attr(ed, s + 4, s + 8, 'link', link['link'])
    ed.page.mouse.dblclick(*word_box(ed, '#editor a'))
    ed.type('help')
    eq(looks(ed, 0), [['see ', 0, {}], ['help', 0, link], [' now', 0, {}]], 'every letter, not just the first')
    # Once the caret has moved, typing at its end is plain again.
    ed.press('ArrowLeft')
    ed.page.wait_for_timeout(50)
    ed.press('ArrowRight')
    ed.page.wait_for_timeout(50)
    ed.type('!')
    eq(looks(ed, 0), [['see ', 0, {}], ['help', 0, link], ['! now', 0, {}]])
    # Running past the link's end drops it.
    ed.select(s + 6, s + 10)
    ed.type('X')
    eq(looks(ed, 0), [['see ', 0, {}], ['he', 0, link], ['Xnow', 0, {}]])


@test
def enter_and_line_breaks_continue_the_formatting(ed):
    style = {'color': '#cc0000', 'size': '24pt', 'font': 'Georgia'}
    fresh(ed, [[0, 'styled'], [0, 'plain']])
    s = ed.leaf('styled')['start']
    bold(ed, s, s + 6)
    for key, value in {**style, 'link': 'https://a.org'}.items():
        set_mark_attr(ed, s, s + 6, key, value)
    ed.caret('styled', None)
    ed.press('Enter')
    eq(pressed(ed, 'bold'), 'true', 'the toolbar shows what typing will do')
    ed.press('Enter')
    ed.type('go on')
    eq(looks(ed, 2), [['go on', 1, style]], 'also after an empty line, and never the link')
    ed.press('Shift+Enter')
    ed.type('x')
    eq(looks(ed, 2), [['go on\u2028x', 1, style]])
    # Moving away drops it.
    ed.press('Enter')
    ed.caret('plain', None)
    ed.type('!')
    eq(looks(ed, 4), [['plain!', 0, {}]])
    # A formatted heading does not format the text after it.
    fresh(ed, [[1, 'Title']])
    s = ed.leaf('Title')['start']
    bold(ed, s, s + 5)
    ed.caret('Title', None)
    ed.press('Enter')
    ed.type('body')
    eq(looks(ed, 1), [['body', 0, {}]])


@test
def deleting_keeps_the_formatting_for_what_is_typed_next(ed):
    fresh(ed, [[0, 'xy']])
    ed.caret('xy', None)
    ed.press('Mod+b')
    ed.type('a')
    ed.press('Backspace')
    eq(pressed(ed, 'bold'), 'true')
    ed.type('b')
    eq(looks(ed, 0), [['xy', 0, {}], ['b', 1, {}]])
    # Deleting on into plain text goes back to plain.
    ed.press('Backspace')
    ed.press('Backspace')
    ed.type('z')
    eq(looks(ed, 0), [['xz', 0, {}]])
    # Bold picked by the user outlasts any number of deletes.
    ed.press('Mod+b')
    ed.press('Backspace')
    ed.press('Backspace')
    eq(ed.texts(), [''])
    ed.type('c')
    eq(looks(ed, 0), [['c', 1, {}]])
    # Fixing a typo in text the ** shortcut made bold stays bold. The first
    # Backspace after the shortcut itself would undo it, so type on first.
    fresh(ed, [[0, '']])
    ed.type('**bolt** ')
    ed.press('Backspace')
    ed.press('Backspace')
    ed.type('d')
    eq(looks(ed, 0), [['bold', 1, {}]])
    # A deleted selection.
    ed.press('Mod+a')
    ed.press('Backspace')
    ed.type('e')
    eq(looks(ed, 0), [['e', 1, {}]])


@test
def formatting_sample_renders(ed):
    ed.open('sample=formatting')
    got = ed.js("""(() => {
      const root = document.getElementById('editor');
      return {
        checked: [...root.querySelectorAll('li[data-checked="true"]')].map((n) => n.textContent),
        nested: [...root.querySelectorAll('ol[data-level="1"] > li')].map((n) => `${n.value}:${n.textContent}`),
        centred: [...root.querySelectorAll('p')].filter((p) => p.style.textAlign === 'center').map((p) => p.textContent),
        lang: [...root.querySelectorAll('pre[data-lang]')].map((p) => p.dataset.lang),
        link: root.querySelector('a[href="https://example.com"]')?.textContent,
      };
    })()""")
    eq(got, {
        'checked': ['Checked task'], 'nested': ['1:Tab nests an item', '2:Shift+Tab lifts it back'],
        'centred': ['A centred line'], 'lang': ['js'], 'link': 'a link',
    })


def table(ed, rows=2, cols=2):
    """A table a1 b1 .. between 'above' and 'below', every b cell bold."""
    fresh(ed, [[0, 'above'], [0, 'below']])
    ed.js("""async ({ rows, cols }) => {
      const { editor: e, view: v } = tpw;
      const { insertTableAt, insertText } = await import('./src/dom/commands.js');
      const ctx = { editor: e, index: v.index, author: 0, now: () => 0 };
      insertTableAt(ctx, v.leaves[0].start, rows, cols);
      const starts = () => v.index.rowsBetween(0, e.blockCount()).filter((r) => r.leaf && r.depth > 0).map((r) => r.start);
      for (let i = 0; i < rows * cols; i++) {
        const text = 'abc'[i % cols] + (Math.floor(i / cols) + 1) + '\\u{1F600}';
        insertText(ctx, starts()[i], starts()[i], text, i % cols === 1 ? 1 : 0);
      }
      e.clearHistory();
      v.refresh();
    }""", {'rows': rows, 'cols': cols})


def cell_state(ed):
    """{cell text: [kind, attrs, marks, valued marks]} for the table."""
    return ed.js("""(() => {
      const out = {};
      for (const r of tpw.view.index.rowsBetween(0, tpw.editor.blockCount())) {
        if (r.leaf && r.depth > 0) out[r.text.slice(0, 2)] = [r.kind, r.attrs, r.spans[0][2], r.spans[0][3] ?? {}];
      }
      return out;
    })()""")


def select_cells(ed, first, *keys):
    ed.caret(first, None)
    for k in keys:
        ed.press(k)
    return ed.js("[...document.querySelectorAll('#editor td.tpw-cell-selected')].map((td) => td.textContent.slice(0, 2))")


@test
def formats_apply_to_the_selected_cells_only(ed):
    table(ed, 3, 3)
    plain = cell_state(ed)
    ops = {
        'colour': (lambda: set_style(ed, 'color', '#ff0000'), 3, {'color': '#ff0000'}),
        'centre': (lambda: click_tb(ed, 'align-center'), 1, {'align': 'center'}),
        'indent': (lambda: click_tb(ed, 'indent'), 1, {'indent': '1'}),
    }
    if ed.backend == 'wasm':  # a mock cell has no kind of its own
        ops['bullets'] = (lambda: click_tb(ed, 'list-bullet'), 0, BULLET)
        ops['heading'] = (lambda: ed.page.select_option(f'{TB} [data-cmd="style"]', '2'), 0, 2)
    for name, (run_op, slot, want) in ops.items():
        eq(select_cells(ed, 'a1', 'Shift+ArrowDown', 'Shift+ArrowDown'), ['a1', 'a2', 'a3'])
        run_op()
        got = cell_state(ed)
        expected = {k: [*v] for k, v in plain.items()}
        for k in ('a1', 'a2', 'a3'):
            expected[k][slot] = want
        eq(got, expected, name)
        eq(ed.js("document.querySelectorAll('#editor td.tpw-cell-selected').length"), 3, f'{name} keeps the cells')
        ed.page.evaluate('tpw.view.focus()')
        ed.press('Mod+z')
        if ed.backend == 'wasm':
            eq(cell_state(ed), plain, f'one undo reverts {name}')
            eq(ed.js("document.querySelectorAll('#editor td.tpw-cell-selected').length"), 3, f'undo of {name} keeps the cells')
            ed.press('Mod+Shift+z')
            eq(cell_state(ed), expected)
            eq(ed.js("document.querySelectorAll('#editor td.tpw-cell-selected').length"), 3, f'redo of {name} keeps the cells')
            ed.press('Mod+z')
        eq(cell_state(ed), plain, name)


def set_style(ed, key, value):
    ed.js("""async ([key, value]) => (await import('./src/dom/formatting.js')).setStyle(tpw.view, key, value)""", [key, value])


@test
def clearing_and_linking_selected_cells_leaves_the_others(ed):
    table(ed)
    before = cell_state(ed)
    eq([before[k][2] for k in ('a1', 'b1', 'a2', 'b2')], [0, 1, 0, 1])
    eq(select_cells(ed, 'a1', 'Shift+ArrowDown'), ['a1', 'a2'])
    eq(pressed(ed, 'bold'), 'false')
    ed.press('Mod+\\')
    eq(cell_state(ed), before, 'b1 between the two stays bold')
    ed.press('Mod+b')
    eq(pressed(ed, 'bold'), 'true', 'the toolbar reads the cells, not what is between them')
    ed.press('Mod+b')
    eq(cell_state(ed), before)
    ed.press('Mod+k')
    ed.page.fill('.tpw-link-url', 'https://x.test/')
    ed.press('Enter')
    linked = cell_state(ed)
    eq([linked[k][3].get('link') for k in ('a1', 'b1', 'a2', 'b2')], ['https://x.test/', None, 'https://x.test/', None])
    eq(select_cells(ed, 'a1', 'Shift+ArrowDown'), ['a1', 'a2'])
    ed.press('Mod+k')
    ed.page.fill('.tpw-link-url', '')
    ed.press('Enter')
    eq(cell_state(ed), before)


@test(backends=['wasm'])
def cells_of_mixed_kinds_become_one_list(ed):
    """Merged cells, a cell with two blocks and one that is a list already."""
    table(ed, 3, 3)
    ed.js("""(() => {
      const e = tpw.editor;
      const at = (t) => tpw.view.leaves.find((r) => r.text.startsWith(t));
      e.setBlockKind(at('a1').start, at('a1').start, 9, 0, 0);
      const a3 = at('a3');
      e.applyEdit(a3.start + a3.len, a3.start + a3.len, '\\n', 0, 0);
      e.tableMergeCells(at('a2').start, 1, 0, 1, 1, 0, 0);
      tpw.view.refresh();
    })()""")
    kinds_now = lambda: [[k, t[:2]] for k, t, d in ed.leaves() if d > 0]  # noqa: E731
    before = kinds_now()
    ed.caret('a1', None)
    ed.press('Shift+ArrowDown')
    ed.press('Shift+ArrowDown')
    chosen = ed.js("[...document.querySelectorAll('#editor td.tpw-cell-selected')].map((td) => td.textContent.slice(0, 2))")
    assert 'a1' in chosen and 'a3' in chosen and 'c1' not in chosen, chosen
    click_tb(ed, 'list-bullet')
    after = kinds_now()
    eq([t for k, t in after if k != BULLET], ['c1', 'c2', 'c3'], 'the empty line in a3 is one of its blocks')
    eq(pressed(ed, 'list-bullet'), 'true')
    click_tb(ed, 'list-bullet')
    eq({k for k, _ in kinds_now()}, {0}, 'and off for all of them')
    ed.press('Mod+z')
    ed.press('Mod+z')
    eq(kinds_now(), before)


@test
def block_commands_leave_a_block_the_selection_only_touches(ed):
    for how in ('heading', 'bullets', 'centre', 'indent'):
        fresh(ed, [[0, 'one'], [0, 'two'], [0, 'three']])
        ed.caret('one', 0)
        ed.press('Shift+ArrowDown')
        eq(ed.sel(), {'anchor': ed.leaf('one')['start'], 'head': ed.leaf('two')['start']})
        if how == 'heading':
            ed.page.select_option(f'{TB} [data-cmd="style"]', '1')
            eq(kinds(ed), [1, 0, 0])
            eq(ed.js(f"document.querySelector('{TB} [data-cmd=style]').value"), '1', 'the toolbar shows the block it changed')
        elif how == 'bullets':
            ed.press('Mod+Shift+8')
            eq(kinds(ed), [BULLET, 0, 0])
            eq(pressed(ed, 'list-bullet'), 'true')
            ed.press('Mod+Shift+8')
            eq(kinds(ed), [0, 0, 0], 'the same selection toggles it off')
        elif how == 'centre':
            ed.press('Mod+Shift+e')
            eq([attrs(ed, i) for i in range(3)], [{'align': 'center'}, {}, {}])
        else:
            ed.press('Mod+]')
            eq([attrs(ed, i) for i in range(3)], [{'indent': '1'}, {}, {}])


@test
def tab_moves_a_list_item_with_its_sub_items(ed):
    def levels():
        return [int(attrs(ed, i).get('indent', 0)) for i in range(6)]
    lines = [[BULLET, 'a'], [BULLET, 'b'], [ORDERED, 'b1', {'indent': '1'}], [BULLET, 'b2', {'indent': '1'}],
             [BULLET, 'c'], [0, 'text', {'indent': '3'}]]
    fresh(ed, lines)
    ed.caret('b', 1)
    ed.press('Tab')
    eq(levels(), [0, 1, 2, 2, 0, 3])
    ed.press('Mod+z')
    eq(levels(), [0, 0, 1, 1, 0, 3], 'one undo step')
    ed.press('Tab')
    ed.press('Shift+Tab')
    eq(levels(), [0, 0, 1, 1, 0, 3])
    ed.press('Shift+Tab')
    eq(levels(), [0, 0, 1, 1, 0, 3], 'an item at the first level keeps its sub-items under it')
    ed.caret('c', 0)
    ed.press('Tab')
    eq(levels(), [0, 0, 1, 1, 1, 3], 'a paragraph is no sub-item')
    fresh(ed, [[BULLET, 'a'], [BULLET, 'b', {'indent': '1'}], [BULLET, 'c', {'indent': '2'}], [0, 'x'], [0, 'y'], [0, 'z']])
    ed.caret('b', 0)
    ed.press('Shift+Tab')
    eq(levels(), [0, 0, 1, 0, 0, 0])


@test
def leaving_a_checklist_drops_the_tick_and_backspace_the_indent(ed):
    done = [TASK, 'done', {'checked': 'true'}]
    fresh(ed, [done, done])
    ed.page.select_option(f'{TB} [data-cmd="style"]', '0')
    eq([kinds(ed), attrs(ed, 0), attrs(ed, 1)], [[0, TASK], {}, {'checked': 'true'}])
    ed.press('Mod+Shift+9')
    eq([kinds(ed)[0], attrs(ed, 0)], [TASK, {}], 'a new item starts unticked')
    fresh(ed, [[0, 'top'], [0, 'deep', {'indent': '2', 'align': 'right'}], [0, 'last', {'indent': '1'}]])
    ed.caret('deep', 0)
    for want in ({'indent': '1', 'align': 'right'}, {'align': 'right'}):
        ed.press('Backspace')
        eq([attrs(ed, 1), attrs(ed, 2), ed.texts()], [want, {'indent': '1'}, ['top', 'deep', 'last']])
    ed.press('Backspace')
    eq(ed.texts(), ['topdeep', 'last'])


@test
def the_toolbar_shows_what_the_next_letter_gets(ed):
    for typed, cmd in (('**bold**', 'bold'), ('*it*', 'italic'), ('`co`', 'code')):
        fresh(ed, [[0, 'x ']])
        ed.caret('x', None)
        ed.type(typed)
        eq(pressed(ed, cmd), 'false', f'{typed}: the next letter is plain')
    fresh(ed, [[0, 'x']])
    ed.caret('x', None)
    ed.press('Mod+,')
    eq([pressed(ed, 'sub'), pressed(ed, 'sup')], ['true', 'false'])
    ed.press('Mod+.')
    eq([pressed(ed, 'sub'), pressed(ed, 'sup')], ['false', 'true'], 'sup took the place of sub')
    ed.type('2')
    eq(spans(ed, 0), [['x', 0, {}], ['2', 64, {}]])


@test
def a_colour_picked_right_after_a_caret_move_waits_for_the_next_letter(ed):
    fresh(ed, [[0, 'abcd']])
    ed.caret('abcd', 1)
    ed.press('Mod+b')
    # The move and the pick happen before the browser reports the move.
    ed.js("""async () => {
      const { setStyle } = await import('./src/dom/formatting.js');
      document.getSelection().modify('move', 'forward', 'character');
      setStyle(tpw.view, 'color', '#cc0000');
    }""")
    ed.page.wait_for_timeout(50)
    ed.type('X')
    eq(spans(ed, 0), [['ab', 0, {}], ['X', 0, {'color': '#cc0000'}], ['cd', 0, {}]], 'and the bold armed before the move is gone')


@test
def bold_armed_in_a_cell_stays_out_of_the_others(ed):
    for leave, where in (('Escape', 'b1'), ('Tab', 'a2'), (None, 'a1')):
        table(ed)
        ed.js("(() => { for (const r of tpw.view.leaves) if (r.len) tpw.editor.toggleMark(r.start, r.start + r.len, 1, false, 0, 0); tpw.view.refresh(); })()")
        ed.caret('a1', None)
        ed.press('Mod+b')
        eq(pressed(ed, 'bold'), 'true')
        ed.press('Shift+ArrowRight')
        eq(ed.js('tpw.view.cells.active'), True)
        if leave:
            ed.press(leave)
        eq(pressed(ed, 'bold'), 'false', leave)
        ed.type('X')
        eq(ed.js('tpw.editor.marksAt(tpw.view.getSelection().head)'), 0, f'{leave}: typed in {where}')


@test
def a_rule_does_not_run_once_the_host_locked_the_view(ed):
    fresh(ed, [[0, 'x '], [0, '']])
    ed.js("(() => { const v = tpw.view, was = v.onChange; v.onChange = (c) => { was(c); if (window.lock) v.setReadOnly(true); }; })()")
    ed.caret('x', None)
    ed.type('**b*')
    ed.js('window.lock = true')
    ed.type('*')
    eq(ed.js('tpw.view.readOnly'), True)
    eq(ed.texts()[0], 'x **b**')


@test(backends=['wasm'])
def lists_in_a_cell_are_drawn_as_lists(ed):
    table(ed, 1, 2)
    ed.caret('a1', None)
    ed.press('Enter')
    ed.type('two')
    ed.press('Enter')
    ed.type('plain')
    a, b = ed.leaf('a1'), ed.leaf('two')
    ed.select(a['start'], b['start'] + 1)
    ed.press('Mod+Shift+7')
    shape = """[...document.querySelectorAll('#editor td')].map((td) => [...td.children].map((el) =>
      el.nodeName === 'OL' ? [...el.children].map((li) => [li.value, getComputedStyle(li).listStyleType]) : el.nodeName))"""
    eq(ed.js(shape), [[[[1, 'decimal'], [2, 'decimal']], 'P'], ['P']])
    left = ed.js("""(() => {
      const td = document.querySelector('#editor td').getBoundingClientRect();
      return document.querySelector('#editor td li').getBoundingClientRect().left - td.left;
    })()""")
    assert left > 15, f'no room for the numbers inside the cell: {left}'
    ed.caret('two', None)
    ed.press('Enter')
    ed.type('three')
    eq(ed.js(shape)[0][0], [[1, 'decimal'], [2, 'decimal'], [3, 'decimal']])
    ed.press('Tab')
    eq(ed.js("document.querySelectorAll('#editor td ol ol > li').length"), 1, 'a nested item gets a nested list')


if __name__ == '__main__':
    run()
