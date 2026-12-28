"""A slow or busy page: it does nothing for a second and more at the worst
moment, and what was done meanwhile still means what it does on a fast one.
Each test puts that second at one exact point, so that none depends on the load
of the machine."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from harness import test, run, eq  # noqa: E402
from test_find import open_find, load_big, INPUT  # noqa: E402
from test_follow import hidden_by  # noqa: E402
from test_lifecycle import COPY  # noqa: E402
from test_meanwhile import SLOW, begin, comment, do, paste_file, settle  # noqa: E402
from test_writer import point  # noqa: E402

STALL = """window.stall = (ms) => {
  const t = performance.now();
  while (performance.now() - t < ms);
}"""


def keys_come_late(ed, key, ms):
    """The page is busy when the first `key` is pressed, and hears of it later."""
    ed.js(f'void ({STALL})')
    ed.js("""(a) => {
      const busy = (e) => {
        if (e.key !== a.key) return;
        removeEventListener('keydown', busy, true);
        stall(a.ms);
      };
      addEventListener('keydown', busy, true);
    }""", {'key': key, 'ms': ms})


@test
def words_typed_without_a_pause_go_with_one_undo(ed):
    ed.open()
    before = ed.leaf('Numbered')['text']
    ed.caret('Numbered', 0)
    keys_come_late(ed, 'd', 900)
    ed.type('abcd')
    ed.press('Mod+z')
    eq(ed.js('tpw.view.leaves.map((r) => r.text)').count(before), 1, 'nothing of them is left')
    ed.caret('Numbered', 0)
    # A pause parts them as ever.
    ed.type('abc')
    ed.page.wait_for_timeout(700)
    ed.type('def')
    ed.press('Mod+z')
    eq(ed.leaf('abc')['text'], 'abc' + before)


@test
def a_late_key_for_a_card_that_has_gone_does_not_edit_the_text(ed):
    begin(ed)
    comment(ed, 'gamma', 'Why?')
    do(ed, "T.select('gamma')")
    ed.page.focus('.tpw-cc-resolve')
    before = ed.js('T.text()')
    keys_come_late(ed, 'Enter', 900)
    ed.js("void T.thread({ op: 'resolve', value: true })")
    ed.page.wait_for_function("T.focus() === 'text'")
    ed.press('Enter')
    eq(ed.js('T.text()'), before)


@test
def a_card_stays_under_the_finger_until_the_click_of_its_tap(ed):
    begin(ed)
    comment(ed, 'gamma', 'Why?')
    do(ed, "T.select('second', 0, 0)")
    where = "document.querySelector('.tpw-cc-resolve').getBoundingClientRect().top"
    at = ed.js(where)
    # Read in the page: it is held for a moment only, which a slow way there and
    # back can outlast.
    held = ed.js("""() => {
      const finger = (type) => document.querySelector('.tpw-cc-resolve').dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerType: 'touch', button: 0 }));
      finger('pointerdown');
      tpw.view.applyUntracked((core) => {
        const at = tpw.view.leaves.find((r) => r.text.startsWith('alpha')).start;
        core.applyEdit(at, at, 'one\\u2028two\\u2028three\\u2028', 9, 1);
      });
      finger('pointerup');
      return new Promise((done) => setTimeout(() => done(document.querySelector('.tpw-cc-resolve').getBoundingClientRect().top), 100));
    }""")
    eq(held, at, 'the click is still to come')
    ed.page.wait_for_function(f'(at) => {where} > at + 20', arg=at)


@test
def a_click_into_the_text_from_a_field_puts_the_caret_where_it_was_made(ed):
    ed.open()
    ed.caret('Type anywhere', 0)
    ed.js(f'void ({STALL})')
    ed.js("""() => {
      const field = document.createElement('input');
      document.body.prepend(field);
      field.focus();
      document.addEventListener('mousedown', () => stall(700));
    }""")
    ed.page.mouse.click(*point(ed, 'Numbered', 4))
    ed.page.wait_for_timeout(50)
    ed.type('X')
    eq(ed.leaf('Numb')['text'][:9], 'NumbXered')


@test
def a_click_in_a_read_only_selection_ends_it_on_a_busy_page_too(ed):
    ed.open()
    r = ed.leaf('This page')
    ed.select(r['start'], r['start'] + 30)
    ed.js('tpw.view.setReadOnly(true)')
    ed.js(f'void ({STALL})')
    ed.js("document.addEventListener('click', () => stall(700))")
    ed.page.mouse.click(*point(ed, 'This page', 9))
    ed.page.wait_for_timeout(50)
    eq(ed.sel(), {'anchor': r['start'] + 9, 'head': r['start'] + 9})
    eq(ed.js(COPY), '')


# The browser answers the key with a paste event a little after it.
PLAIN = """(ms) => {
  window.asked = 0;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: () => ((asked += 1), new Promise(() => {})) } });
  window.paste = (text) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    data.setData('text/html', `<b>${text}</b>`);
    tpw.view.root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  };
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyV') return;
    e.preventDefault();
    stall(ms);
    setTimeout(() => paste('plain'), 10);
  });
}"""


@test
def pasting_without_the_format_does_so_however_late_the_paste_comes(ed):
    for ms in (0, 300, 1200):
        ed.open()
        ed.caret('Numbered', 0)
        ed.js(f'void ({STALL})')
        ed.js(PLAIN, ms)
        ed.press('Mod+Shift+KeyV')
        ed.page.wait_for_function("tpw.view.leaves.some((r) => r.text.startsWith('plainNumbered'))")
        ed.page.wait_for_timeout(150)
        eq(ed.js("[document.querySelectorAll('#editor ol strong').length, asked]"), [0, 0], f'{ms}: nor is the user asked about the clipboard')
        # From the browser's menu, which has no key.
        ed.js("paste('bold')")
        eq(ed.js("document.querySelector('#editor ol strong')?.textContent"), 'bold')


@test
def what_is_typed_while_a_picture_is_read_goes_after_it(ed):
    begin(ed)
    ed.js(SLOW)
    do(ed, "T.select('gamma', 5, 5)")
    paste_file(ed)
    ed.type('xy')
    ed.js('T.read()')
    ed.page.wait_for_function("document.querySelectorAll('#editor img').length === 2")
    settle(ed)
    ed.type('z')
    texts = ed.texts()
    at = next(i for i, t in enumerate(texts) if t.startswith('alpha'))
    eq([t[:20] for t in (texts[at], texts[at + 1][:2], texts[at + 2])], ['alpha beta gamma', '![', 'xyz delta'])


@test
def pictures_that_are_read_late_stand_in_the_order_they_were_pasted(ed):
    for ready in (('one', 'two'), ('two', 'one')):
        begin(ed)
        ed.js("""() => {
          const held = {};
          window.read = (name) => held[name].ok();
          for (const [on, name] of [[Blob.prototype, 'arrayBuffer'], [FileReader.prototype, 'readAsDataURL']]) {
            const real = on[name];
            on[name] = function (...a) {
              const file = this.name ?? a[0].name;
              held[file] ??= {};
              held[file].wait ??= new Promise((ok) => { held[file].ok = ok; });
              return held[file].wait.then(() => real.apply(this, a));
            };
          }
        }""")
        do(ed, "T.select('gamma', 5, 5)")
        for name in ('one', 'two'):
            paste_file(ed, f'{name}.png')
        ed.type('xy')
        for i, name in enumerate(ready):
            ed.js(f"read('{name}.png')")
            ed.page.wait_for_function(f"document.querySelectorAll('#editor img').length === {i + 2}")
            settle(ed)
        texts = ed.texts()
        at = next(i for i, t in enumerate(texts) if t.startswith('alpha'))
        eq([t[:5] for t in texts[at:at + 4]], ['alpha', '![one', '![two', 'xy de'], f'{ready[0]} is read first')


@test
def a_wheel_heard_of_after_the_keys_that_followed_it_does_not_hide_the_caret(ed):
    for before, hidden in ((-300, False), (300, True)):
        long_document(ed)
        ed.js("addEventListener('keydown', (e) => { window.typed = e.timeStamp; }, true)")
        ed.type('x')
        ed.js("""(ms) => {
          const wheel = new WheelEvent('wheel', { bubbles: true });
          Object.defineProperty(wheel, 'timeStamp', { value: typed + ms });
          tpw.view.root.dispatchEvent(wheel);
          tpw.view.scroller.scrollTop += 700;
        }""", before)
        ed.page.wait_for_timeout(300)
        eq(hidden_by(ed) > 1, hidden, 'only who scrolls after the last key goes away from the caret')


FOUND = '(q) => tpw.find.res?.query === q && !tpw.find._run'


def find_qoph(ed, load):
    load(ed)
    ed.js("""() => {
      const end = tpw.editor.len();
      tpw.editor.applyEdit(end, end, ' zyzzyva qoph zyzzyva zyzzyva zyzzyvas', 1, 0, 0);
      tpw.view._sync();
    }""")
    open_find(ed)
    ed.page.fill(INPUT, 'qoph')
    ed.page.wait_for_function(FOUND, arg='qoph', timeout=30000)


@test(backends=['wasm'])
def enter_right_after_a_query_goes_on_from_what_it_finds(ed):
    for load in (lambda ed: ed.open(), load_big):
        find_qoph(ed, load)
        ed.page.focus(INPUT)
        ed.press('Mod+a')
        ed.type('zyzzyva')
        ed.press('Enter')
        ed.page.wait_for_function(FOUND, arg='zyzzyva', timeout=30000)
        eq(ed.page.inner_text('.tpw-find-count'), '3 of 4', 'in a long document as in a short one')


@test(backends=['wasm'])
def replace_all_right_after_a_query_replaces_what_it_says(ed):
    find_qoph(ed, load_big)
    ed.js("""() => {
      tpw.find.replaceInput.value = 'aleph';
      tpw.find.setQuery('zyzzyva');
      tpw.find.replaceAllBtn.click();
    }""")
    text = ed.js('tpw.editor.textContent(tpw.editor.len() - 60, tpw.editor.len())')
    assert text.endswith(' aleph qoph aleph aleph alephs'), text


@test(backends=['wasm'])
def escape_right_after_a_query_selects_nothing_of_the_one_before(ed):
    find_qoph(ed, load_big)
    before = ed.sel()
    ed.js("tpw.find.setQuery('zyzzyva')")
    ed.press('Escape')
    eq([ed.sel(), ed.js('tpw.view.hasFocus()')], [before, True])


def long_document(ed):
    ed.open()
    ed.js("""() => {
      tpw.view.virtualizeAbove = 50;
      tpw.editor.load(Array.from({ length: 900 }, (_, i) => `line ${i} ${'word '.repeat(i % 40)}`).join('\\n'), 0);
      tpw.view.refresh();
      tpw.view.focus();
      tpw.view.setCaret(tpw.view.index.firstLeaf().start + 3);
    }""")
    return ed.page.locator('#scroller').bounding_box()


@test
def a_click_into_text_that_still_scrolls_puts_the_caret_there(ed):
    box = long_document(ed)
    x, y = box['x'] + 300, box['y'] + 200
    line = ed.js("([x, y]) => document.elementFromPoint(x, y).textContent.slice(0, 6)", [x, y])
    ed.js(f'void ({STALL})')
    # The next part of the text is drawn before the browser tells of the click.
    ed.js("""() => {
      document.addEventListener('pointerdown', () => {
        tpw.view.scroller.scrollTop += 4000;
        tpw.view._scheduleWindow();
      });
      document.addEventListener('mousedown', () => stall(60));
    }""")
    ed.page.mouse.click(x, y)
    settle(ed)
    eq(ed.js("(at) => tpw.view.textBlocks(at, at)[0].text.slice(0, 6)", ed.sel()['head']), line)


@test
def typing_into_a_scroll_ends_with_the_caret_in_sight_however_late_the_text_comes(ed):
    for ms in (150, 700, 1500):
        long_document(ed)
        ed.js(f'void ({STALL})')
        ed.js("(ms) => document.addEventListener('beforeinput', () => stall(ms), { once: true, capture: true })", ms)
        ed.press('PageDown')
        ed.page.wait_for_timeout(80)
        ed.type('x')
        ed.page.wait_for_timeout(900)
        eq(round(hidden_by(ed)), 0, f'{ms} ms')


if __name__ == '__main__':
    run()
