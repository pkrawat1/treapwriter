"""A pattern typed into the find bar that would run for longer than anyone
waits. It is tried in a worker first (find-trial.js), so the page goes on
answering, and the bar says so when the time is up."""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(__file__))
from harness import test, run, eq  # noqa: E402
from test_find import open_find, label, highlighted, INPUT  # noqa: E402

REGEX = '.tpw-find-opt[title^="Regular"]'


def wait_label(ed, want, seconds=10):
    end = time.time() + seconds
    while time.time() < end:
        if label(ed) == want:
            return
        time.sleep(0.05)
    raise AssertionError(f'the bar says {label(ed)!r}, not {want!r}')


@test
def a_pattern_that_would_not_end_is_given_up_and_the_page_goes_on(ed):
    ed.open()
    # Forty letters and a mark: "(a+)+$" has a million million ways to read
    # the letters before it can say that the line does not end with them.
    ed.js("tpw.editor.load('" + 'a' * 40 + "!\\nsecond line', 0); tpw.view.refresh()")
    ed.js('tpw.find.trial.budgetMs = 500')
    open_find(ed, 'a')
    ed.page.click(REGEX)
    ed.page.fill(INPUT, '(a+)+$')
    # It runs now, and not here: the page answers and the text takes typing.
    eq(ed.js('1 + 1'), 2)
    eq(label(ed), 'Searching\u2026')
    wait_label(ed, 'Pattern takes too long')
    assert ed.js("document.querySelector('.tpw-find-input').classList.contains('invalid')")
    eq(highlighted(ed) + highlighted(ed, 'find-current'), [])
    eq(ed.js('tpw.find.res'), None)
    # The next pattern has a worker of its own and is found as ever.
    ed.page.fill(INPUT, '(sec|lin)+')
    wait_label(ed, '1 of 2')
    assert not ed.js("document.querySelector('.tpw-find-input').classList.contains('invalid')")
    ed.page.fill(INPUT, 'a+!')
    eq(label(ed), '1 of 1')
    ed.page.keyboard.press('Escape')
    ed.caret('second', 0)
    ed.type('typed ')
    eq(ed.texts()[1], 'typed second line')


@test
def a_slow_pattern_left_behind_does_not_come_back(ed):
    ed.open()
    ed.js("tpw.editor.load('" + 'a' * 40 + "!\\nsecond line', 0); tpw.view.refresh()")
    open_find(ed, 'a')
    ed.page.click(REGEX)
    ed.page.fill(INPUT, '(a+)+$')
    eq(label(ed), 'Searching\u2026')
    # Typed over before its time was up: its worker is ended with it.
    ed.page.fill(INPUT, 'second')
    eq(label(ed), '1 of 1')
    time.sleep(0.3)
    eq(label(ed), '1 of 1')
    # And so it is when the bar closes on one.
    ed.page.fill(INPUT, '(a+)+$')
    ed.page.keyboard.press('Escape')
    eq(ed.js('tpw.find.trial._pending'), None)


run()
