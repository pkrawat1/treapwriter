"""The page at phone, tablet and desktop widths, and on paper."""
from harness import test, eq, run

WIDTHS = (375, 600, 1200)


def settle(ed, ms=150):
    ed.page.wait_for_timeout(ms)


def column(ed):
    return ed.js("(() => { const r = document.querySelector('#editor > p').getBoundingClientRect(); return { left: r.left, width: r.width }; })()")


def outside(ed, selector):
    """The visible elements that reach past the window or the page's sides."""
    return ed.js("""(sel) => {
      const page = document.getElementById('page').getBoundingClientRect();
      return [...document.querySelectorAll(sel)].map((e) => [e.textContent, e.getBoundingClientRect()])
        .filter(([, r]) => r.width && (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight))
        .map(([t, r]) => [t, r.left, r.top, r.right, r.bottom]);
    }""", selector)


def open_at(ed, width):
    ed.page.set_viewport_size({'width': width, 'height': 800})
    ed.open()


@test
def a_comment_box_leaves_the_text_its_width(ed):
    out = {}
    for width in WIDTHS:
        open_at(ed, width)
        before = column(ed)
        assert before['width'] > width * 0.5, before
        row = ed.js("(() => { const r = tpw.view.leaves.find((l) => l.kind === 0 && l.depth === 0 && l.len > 20); return { start: r.start, len: r.len }; })()")
        ed.select(row['start'] + 3, row['start'] + 12)
        # The button is in the More menu on a phone.
        ed.press('Mod+Alt+KeyM')
        settle(ed)
        eq(outside(ed, '.tpw-comments button, .tpw-comments textarea'), [], f'composer at {width}')
        assert abs(column(ed)['width'] - before['width']) <= 8, (width, before, column(ed))
        ed.type('look \U0001F600')
        ed.page.click('.tpw-cc-submit')
        settle(ed)
        after = column(ed)
        assert abs(after['width'] - before['width']) <= 8, (width, before, after)
        eq(outside(ed, '.tpw-comments button, .tpw-comments textarea'), [], f'card at {width}')
        # The card lies below the text it is about, or beside it.
        over = ed.js("""(() => {
          const c = document.querySelector('.tpw-comment-card').getBoundingClientRect();
          return [...document.querySelectorAll('.tpw-comment-on')].some((s) => {
            const r = s.getBoundingClientRect();
            return r.left < c.right && r.right > c.left && r.top < c.bottom && r.bottom > c.top;
          });
        })()""")
        eq(over, False, f'the card covers its text at {width}')
        ed.page.click('.tpw-cc-reply-input')
        ed.type('ok')
        ed.page.click('.tpw-cc-reply-send')
        eq(ed.js('tpw.comments.store.list()[0].replies.length'), 1)
        out[width] = round(after['left'] - before['left'])
    return out


@test
def on_a_narrow_page_a_card_shows_while_its_text_is_in_use(ed):
    open_at(ed, 375)
    row = ed.js("(() => { const r = tpw.view.leaves.find((l) => l.kind === 0 && l.depth === 0 && l.len > 20); return { start: r.start, len: r.len }; })()")
    ed.js("([a, b]) => tpw.comments.addComment('one', a, b)", [row['start'] + 3, row['start'] + 12])
    ed.select(row['start'], row['start'])
    settle(ed)
    eq(ed.js("document.querySelectorAll('.tpw-comment-card').length"), 0)
    ed.page.click('.tpw-comment-on')
    settle(ed)
    eq(ed.js("document.querySelectorAll('.tpw-comment-card').length"), 1)
    # With no line left below the text the card goes above it.
    ed.js("""(() => {
      const s = document.querySelector('.tpw-comment-on').getBoundingClientRect();
      const sc = document.getElementById('scroller');
      sc.style.maxHeight = `${s.bottom + 10 - sc.getBoundingClientRect().top}px`;
      dispatchEvent(new Event('resize'));
    })()""")
    settle(ed)
    eq(ed.js("document.querySelector('.tpw-comment-card').getBoundingClientRect().top < document.querySelector('.tpw-comment-on').getBoundingClientRect().top"), True)


@test
def the_table_bar_stays_on_the_page(ed):
    for width in WIDTHS:
        open_at(ed, width)
        ed.js("""(() => {
          const t = document.querySelector('#editor td p');
          tpw.view.focus();
          tpw.view.setCaret(t.tpwRow.start);
        })()""")
        settle(ed)
        r = ed.js("""(() => {
          const bar = document.querySelector('.tpw-table-toolbar');
          const b = bar.getBoundingClientRect(), p = document.getElementById('page').getBoundingClientRect();
          const buttons = [...bar.querySelectorAll('button:not([hidden])')];
          const table = document.querySelector('#editor table').getBoundingClientRect();
          buttons[buttons.length - 1].scrollIntoView({ inline: 'end', block: 'nearest' });
          const last = buttons[buttons.length - 1].getBoundingClientRect();
          return { left: b.left - p.left, right: p.right - b.right, height: b.height, hidden: bar.hidden,
            above: table.top - b.bottom, last: b.right - last.right,
            sideways: document.getElementById('scroller').scrollWidth - document.getElementById('scroller').clientWidth };
        })()""")
        assert not r['hidden'] and r['left'] >= 0 and r['right'] >= 0, (width, r)
        assert r['height'] < 34 and r['above'] >= 0, (width, r)
        assert r['last'] >= 0, f'the last button can be scrolled to: {width} {r}'
        eq(r['sideways'], 0, f'nothing makes the page scroll sideways at {width}')


@test
def print_has_the_text_and_nothing_the_editor_drew_on_it(ed):
    open_at(ed, 1200)
    row = ed.js("(() => { const r = tpw.view.leaves.find((l) => l.kind === 0 && l.depth === 0 && l.len > 20); return { start: r.start, text: r.text }; })()")
    ed.js("([a, b]) => tpw.comments.addComment('not for paper', a, b)", [row['start'], row['start'] + 8])
    ed.js('tpw.find.open()')
    ed.type(row['text'][:3])
    ed.press('Enter')
    settle(ed, 300)
    look = """(() => {
      const css = (e, p, pseudo) => getComputedStyle(e, pseudo)[p];
      const span = document.querySelector('.tpw-comment-on');
      const editor = document.getElementById('editor');
      return {
        panel: css(document.querySelector('.tpw-comments'), 'display'),
        card: document.querySelector('.tpw-comment-card').getBoundingClientRect().height,
        page: document.getElementById('page').getBoundingClientRect().width,
        text: document.querySelector('#editor > p').getBoundingClientRect().width,
        width: document.documentElement.clientWidth,
        tint: css(span, 'backgroundColor'), line: css(span, 'borderBottomStyle'),
        marks: css(editor, 'backgroundColor', `::highlight(${tpw.view.highlights.nameOf('find')})`),
        current: css(editor, 'backgroundColor', `::highlight(${tpw.view.highlights.nameOf('find-current')})`),
        found: CSS.highlights.size,
      };
    })()"""
    screen = ed.js(look)
    assert screen['found'] > 0 and screen['tint'] != 'rgba(0, 0, 0, 0)', screen
    eq(screen['marks'], 'rgb(255, 229, 138)')
    ed.page.emulate_media(media='print')
    paper = ed.js(look)
    eq(paper['panel'], 'none')
    eq(paper['card'], 0)
    eq([paper['page'], paper['text']], [paper['width'], paper['width']])
    eq([paper['tint'], paper['line']], ['rgba(0, 0, 0, 0)', 'none'])
    eq([paper['marks'], paper['current']], ['rgba(0, 0, 0, 0)'] * 2)


if __name__ == '__main__':
    run()
