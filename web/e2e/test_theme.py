"""Light and dark: the page follows the system, data-theme overrides it, print
stays light, and text is readable on whatever is behind it."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from harness import BASE, test, run, eq  # noqa: E402

# Colours as the page resolves them. `contrast` walks up from an element and
# lays every translucent background on the one behind it.
HELPERS = """(() => {
  const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (css) => {
    cv.clearRect(0, 0, 1, 1);
    cv.fillStyle = css;
    cv.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = cv.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
  const lum = (c) => {
    const [r, g, b] = c.map((x) => x / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const el = (x) => (typeof x === 'string' ? document.querySelector(x) : x);
  const behind = (e) => {
    const stack = [];
    for (let n = el(e); n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      stack.push(c);
      if (c[3] === 1) break;
    }
    return stack.reduceRight((under, c) => over(c, under), [255, 255, 255]);
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  window.theme = {
    rgba, over, ratio,
    bg: (e) => lum(behind(e)),
    behind,
    contrast: (e) => ratio(over(rgba(getComputedStyle(el(e)).color), behind(e)), behind(e)),
    mark: (name) => {
      const cs = getComputedStyle(document.getElementById('editor'), `::highlight(${name})`);
      return { bg: rgba(cs.backgroundColor), text: rgba(cs.color) };
    },
  };
})()"""

CHROME = ['body', '.wg-app-row', '.wg-fmt-row', '.wg-statusbar', '.wg-page', '.wg-comment-card', '.wg-find', '.wg-table-menu', '.wg-file-menu', '.wg-tb-palette']


def open_all(ed, scheme, theme=None):
    """The formatting sample with every control that has a surface on show."""
    ed.page.emulate_media(color_scheme=scheme)
    ed.page.set_viewport_size({'width': 1500, 'height': 900})
    ed.open('sample=formatting')
    if theme:
        ed.js('(t) => { document.documentElement.dataset.theme = t; }', theme)
    ed.js(HELPERS)
    row = ed.leaf('This page edits')
    ed.js("([a, b]) => { wg.comments.addComment('a note', a, b); }", [row['start'], row['start'] + 9])
    cell = ed.js("(() => { const r = document.querySelector('#editor td').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")
    ed.page.mouse.click(*cell, button='right')
    ed.page.wait_for_selector('.wg-table-menu:not([hidden])')
    ed.js("wg.find.open()")
    ed.page.wait_for_selector('.wg-find:not([hidden])')
    ed.page.wait_for_selector('.wg-comment-card')


def surfaces(ed):
    return ed.js("(list) => Object.fromEntries(list.map((s) => [s, theme.bg(s)]))", CHROME)


@test
def a_dark_system_gives_a_dark_page_with_readable_text(ed):
    open_all(ed, 'dark')
    lum = surfaces(ed)
    assert all(v < 0.05 for v in lum.values()), lum
    body = ed.js("""[...document.querySelectorAll('#editor p, #editor h1, #editor h2, #editor li, #editor td, #editor pre')]
      .filter((e) => e.textContent.trim() && !e.dataset.checked?.includes('true')).map((e) => [e.textContent.slice(0, 20), theme.contrast(e)])""")
    assert len(body) > 10 and all(c >= 7 for _, c in body), body
    rest = ed.js("""['#editor blockquote', '#editor a', '#editor li[data-checked=true]', '#editor p code', '.wg-app-row button', '.wg-app-row .badge', '.wg-nav a',
      '.wg-nav a[aria-current]', '.stats', '.wg-statusbar', '.wg-fmt-toolbar button', '.wg-fmt-toolbar button[aria-pressed]', '.wg-fmt-toolbar select', '.wg-comment-card', '.wg-cc-time',
      '.wg-comments button', '.wg-comments textarea', '.wg-find input', '.wg-find button', '.wg-find-count', '.wg-table-menu button:not([aria-disabled=true])', '.wg-file-menu button', '.wg-comment-on']
      .map((s) => [s, document.querySelector(s) && theme.contrast(s)])""")
    assert all(c is not None and c >= 4.5 for _, c in rest), rest
    eq(ed.js("getComputedStyle(document.documentElement).colorScheme"), 'light dark')
    return {'least': round(min(c for _, c in rest), 1)}


@test
def data_theme_overrides_the_system_both_ways(ed):
    open_all(ed, 'dark', 'light')
    lum = surfaces(ed)
    assert all(v > 0.8 for v in lum.values()), lum
    eq(ed.js("getComputedStyle(document.body).color"), 'rgb(31, 35, 40)')
    eq(ed.js("getComputedStyle(document.documentElement).colorScheme"), 'light')
    open_all(ed, 'light')
    light = surfaces(ed)
    eq(light, lum, 'a light system looks the same as the override')
    ed.js("document.documentElement.dataset.theme = 'dark'")
    lum = surfaces(ed)
    assert all(v < 0.05 for v in lum.values()), lum
    assert ed.js("theme.bg('.wg-find input')") < 0.1, 'the browser draws its own controls dark'


@test
def paper_is_light_whatever_the_screen_is(ed):
    for theme in (None, 'dark'):
        open_all(ed, 'dark', theme)
        ed.page.emulate_media(media='print', color_scheme='dark')
        got = ed.js("""({ page: theme.behind('.wg-page'), cell: theme.behind('#editor td'), code: theme.behind('#editor pre'),
          text: getComputedStyle(document.querySelector('#editor p')).color, scheme: getComputedStyle(document.documentElement).colorScheme,
          low: Math.min(...[...document.querySelectorAll('#editor p, #editor pre, #editor blockquote, #editor a')].filter((e) => e.textContent.trim()).map((e) => theme.contrast(e))) })""")
        eq(got['page'], [255, 255, 255])
        eq([got['text'], got['scheme']], ['rgb(0, 0, 0)', 'light'])
        assert min(got['cell'] + got['code']) > 230 and got['low'] >= 4.5, got
        ed.page.emulate_media(media='screen', color_scheme='dark')


@test
def colours_the_author_chose_stay_and_text_on_a_highlight_is_readable(ed):
    ed.page.emulate_media(color_scheme='dark')
    ed.open('sample=formatting')
    ed.js(HELPERS)
    ed.js("""(() => {
      const row = wg.view.leaves.find((r) => r.text.startsWith('Strike this'));
      const at = row.start + row.text.indexOf('a highlight');
      wg.editor.toggleMark(at, at + 1, 8, true, 1, 0);
      wg.editor.setMarkAttr(at + 2, at + 6, 'link', 'https://example.com', 1, 0);
      wg.editor.setMarkAttr(at + 7, at + 9, 'color', '#990000', 1, 0);
      wg.view.refresh();
    })()""")
    got = ed.js("""(() => {
      const spans = [...document.querySelectorAll('#editor span[style*=background-color]')];
      const red = [...document.querySelectorAll('#editor span[style]')].find((s) => s.textContent === 'red text');
      return { red: getComputedStyle(red).color, spans: spans.map((s) => [getComputedStyle(s).backgroundColor, theme.contrast(s)]),
        own: spans.map((s) => getComputedStyle(s).color), code: theme.contrast('#editor span[style*=background-color] code') };
    })()""")
    eq(got['red'], 'rgb(204, 0, 0)')
    assert len(got['spans']) >= 4 and all(bg == 'rgb(255, 242, 204)' and c >= 5 for bg, c in got['spans']), got
    assert 'rgb(153, 0, 0)' in got['own'] and got['code'] >= 7, got
    # On a light page the text takes its colour from around it, as before.
    ed.js("document.documentElement.dataset.theme = 'light'")
    eq(ed.js("getComputedStyle([...document.querySelectorAll('#editor span[style*=background-color]')].at(-1)).color"), 'rgb(31, 35, 40)')


@test
def matches_cell_selection_and_comments_show_on_both(ed):
    for scheme in ('light', 'dark'):
        open_all(ed, scheme)
        ed.type('page')
        ed.page.wait_for_function("['find', 'find-current'].some((n) => CSS.highlights.get(wg.view.highlights.nameOf(n))?.size > 0)")
        got = ed.js("""(() => {
          const p = theme.behind('.wg-page');
          const text = theme.rgba(getComputedStyle(document.querySelector('#editor p')).color);
          const marks = ['find', 'find-current'].map((n) => theme.mark(wg.view.highlights.nameOf(n))).map((m) => [theme.ratio(m.text, m.bg), theme.ratio(m.bg, p)]);
          const td = document.querySelector('#editor td');
          td.classList.add('wg-cell-selected');
          const tint = theme.rgba(/(?:rgba?|color)\\([^)]*\\)/.exec(getComputedStyle(td).boxShadow)[0]);
          td.classList.remove('wg-cell-selected');
          const cell = theme.over(tint, p);
          return { marks, cell: [theme.ratio(text, cell), theme.ratio(cell, p)], comment: [theme.contrast('.wg-comment-on'), theme.ratio(theme.behind('.wg-comment-on'), p)] };
        })()""")
        assert all(text >= 4.5 for text, _ in got['marks']), (scheme, got)
        for text, against in [got['cell'], got['comment']]:
            assert text >= 4.5 and against >= 1.1, (scheme, got)
        if scheme == 'dark':
            assert all(against >= 3 for _, against in got['marks']), got


@test
def an_embedded_editor_follows_the_page_around_it(ed):
    open_all(ed, 'dark')
    surface = lambda: ed.js("getComputedStyle(document.querySelector('.wg-page')).backgroundColor")
    dark = surface()
    # Without the class the page is a host's, which says nothing of a dark theme.
    ed.js("document.body.classList.remove('wg-app')")
    eq(surface(), 'rgb(255, 255, 255)')
    ed.js("document.documentElement.style.colorScheme = 'light dark'")
    eq(surface(), dark)
    ed.js("document.documentElement.style.colorScheme = ''; document.documentElement.dataset.theme = 'dark'")
    eq(surface(), dark)


@test
def the_image_popover_is_dark_too(ed):
    ed.page.emulate_media(color_scheme='dark')
    ed.open()
    ed.js(HELPERS)
    img = ed.page.locator('#editor img.wg-image').first
    img.scroll_into_view_if_needed()
    img.click()
    ed.page.wait_for_selector('.wg-image-pop:not([hidden])')
    assert ed.js("theme.contrast('.wg-image-pop')") >= 7
    eq(ed.js("getComputedStyle(document.querySelector('.wg-image-pop')).backgroundColor"),
       ed.js("getComputedStyle(document.querySelector('.wg-fmt-row')).backgroundColor"))


@test
def suggestions_are_readable_on_both(ed):
    for scheme in ('light', 'dark'):
        ed.page.emulate_media(color_scheme=scheme)
        ed.open()
        ed.js(HELPERS)
        row = ed.leaf('This page edits')
        ed.js("([a, b]) => { wg.view.setMode('suggest'); wg.view.setSelection(a, b); }", [row['start'], row['start'] + 4])
        ed.press('Backspace')
        ed.type('That')
        ed.page.wait_for_selector('.wg-sug-card')
        got = ed.js("['ins.wg-sug-ins', 'del.wg-sug-del', '.wg-sug-card', '.wg-sug-card .wg-sug-accept', '.wg-sug-card .wg-sug-reject'].map((q) => [q, theme.contrast(q)])")
        assert all(c >= 4.5 for _, c in got), (scheme, got)
        # The card in use is outlined in its author's colour.
        edges = "(() => { const s = getComputedStyle(document.querySelector('.wg-sug-card')); return [s.borderRightColor, s.borderLeftColor]; })()"
        assert ed.js("document.querySelector('.wg-sug-card.wg-active') !== null")
        eq(*ed.js(edges))
        ed.caret('Lists')
        ed.page.wait_for_function("!document.querySelector('.wg-sug-card.wg-active')")
        assert len(set(ed.js(edges))) == 2, ed.js(edges)


@test
def the_field_for_a_reply_is_readable_on_both(ed):
    for scheme in ('light', 'dark'):
        ed.page.emulate_media(color_scheme=scheme)
        ed.open()
        ed.js(HELPERS)
        at = ed.leaf('This page edits')['start']
        ed.js("(at) => wg.comments.addComment('Hello', at, at + 4)", at)
        ed.page.wait_for_selector('.wg-cc-reply-input')
        got = ed.js("""(() => {
          const el = document.querySelector('.wg-cc-reply-input');
          const { over, ratio, behind, rgba, contrast } = theme;
          return [contrast(el), ratio(over(rgba(getComputedStyle(el, '::placeholder').color), behind(el)), behind(el))];
        })()""")
        assert all(c >= 4.5 for c in got), (scheme, got)


@test
def the_collab_page_is_dark_too_and_names_on_carets_are_readable(ed):
    ed.page.emulate_media(color_scheme='dark')
    ed.page.goto(f'{BASE}/dom-collab.html?backend={ed.backend}')
    ed.page.wait_for_selector('.collab-client .wg-dom p, .collab-client .wg-dom h1')
    ed.page.click('.collab-client .wg-dom >> nth=0')
    ed.page.keyboard.type('hi')
    ed.page.wait_for_selector('.wg-remote-flag', state='attached')
    ed.js(HELPERS)
    lum = ed.js("(list) => list.map((s) => [s, theme.bg(s)])", ['.collab-client', '.collab-client-header', '.wg-page', '.collab-log', '.wg-toolbar'])
    assert all(v < 0.05 for _, v in lum), lum
    low = ed.js("""['.wg-remote-flag', '.author-chip', '.client-status', '.convergence-badge', '.collab-client-header button', '.collab-client .wg-dom p', '.collab-log']
      .flatMap((s) => [...document.querySelectorAll(s)].map((e) => [s, theme.contrast(e)]))""")
    assert all(c >= 4.5 for _, c in low), low
    # The colours of the first forty authors.
    for scheme in ('dark', 'light'):
        ed.page.emulate_media(color_scheme=scheme)
        worst = ed.js("""async () => {
          const { authorColor } = await import('./src/colors.js');
          const flag = document.querySelector('.wg-remote-flag');
          const all = [];
          for (let id = 1; id <= 40; id++) {
            flag.style.setProperty('--wg-peer', authorColor(id));
            all.push(theme.contrast(flag));
          }
          return Math.min(...all);
        }""")
        assert worst >= 4.5, (scheme, worst)


if __name__ == '__main__':
    run()
