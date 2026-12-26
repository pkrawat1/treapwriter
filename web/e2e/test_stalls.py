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


if __name__ == '__main__':
    run()
