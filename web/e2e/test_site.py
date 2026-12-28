"""The website (site/ and docs/, built by scripts/build-site.mjs), served from
the sub path that GitHub Pages gives it. Every test fails on an error in the
console, a file that is not there, and anything that the page's security policy
refused or that went to another host."""
import atexit
import contextlib
import functools
import html
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from urllib.parse import unquote, urldefrag, urljoin, urlsplit

import pdf
import serve
from harness import FIREFOX, eq, run, test

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SOURCE = 'https://github.com/pkrawat1/treapwriter'
SUB = '/treapwriter/'
GUIDES = ['usage', 'plugins', 'internals']
PAGES = ['', 'docs/'] + [f'docs/{g}.html' for g in GUIDES]
EXAMPLES = {'full': 'full', 'together': 'collab', 'review': 'review', 'versions': 'versions', 'files': 'files', 'plugin': 'plugin', 'bare': 'bare'}

REFUSED = """
window.__refused = [];
document.addEventListener('securitypolicyviolation', (e) => window.__refused.push(`${e.violatedDirective} ${e.blockedURI}`));
"""

answers = []  # (path, status) of every request, whichever page made it


class Handler(serve.QuietHandler):
    def translate_path(self, path):
        # Nothing is there outside the sub path, as on GitHub's server.
        return super().translate_path(path[len(SUB) - 1:]) if path.startswith(SUB) else os.path.join(self.directory, 'outside')

    def send_response(self, code, message=None):
        answers.append((self.path, code))
        super().send_response(code, message)


@functools.cache
def site():
    """Builds and serves it once. Returns its folder and its address."""
    out = tempfile.mkdtemp()
    atexit.register(shutil.rmtree, out, True)
    subprocess.run(['node', os.path.join(REPO, 'scripts/build-site.mjs'), out], check=True, stdout=subprocess.DEVNULL)
    server = serve.Server(('127.0.0.1', 0), functools.partial(Handler, directory=out))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return out, f'http://127.0.0.1:{server.server_port}{SUB}'


# Not wait_for_function: that puts a script into the page as text, which the
# page's policy refuses.
def wait(ed, expr, arg=None, seconds=20):
    end = time.time() + seconds
    while not ed.js(expr, arg):
        assert time.time() < end, f'never true: {expr} {arg or ""}'
        time.sleep(0.05)


@contextlib.contextmanager
def visit(ed):
    _, base = site()
    asked, said = [], []
    ed.page.on('request', lambda r: asked.append(r.url))
    ed.page.on('console', lambda m: m.type == 'error' and said.append(m.text))
    ed.page.on('requestfailed', lambda r: said.append(f'failed: {r.url}'))
    ed.page.add_init_script(REFUSED)
    answers.clear()

    def go(path):
        # Firefox calls a module that a page left behind an error of that page.
        rest()
        ed.page.goto(base + path)
        wait(ed, "document.readyState === 'complete'")
        return base + path

    def check():
        eq(ed.js('window.__refused'), [], 'refused by the policy')

    def rest():
        # An example starts a moment after it comes near, which front.js calls
        # 500 pixels.
        wait(ed, """[...document.querySelectorAll('.example')].every((e) => {
          const { top, bottom } = e.getBoundingClientRect();
          const far = top > innerHeight + 500 || bottom < -500;
          return !e.querySelector('.stage[aria-busy]') && (far || e.querySelector('.tpw-dom'));
        })""")

    go.check = check
    yield go
    rest()
    check()
    eq(said, [])
    eq([a for a in answers if a[1] >= 400], [])
    eq([u for u in asked if not u.startswith((base, 'data:', 'blob:'))], [], 'asked of another host')


def start(ed, id):
    ed.js("(id) => document.getElementById(id).scrollIntoView({ block: 'center' })", id)
    wait(ed, "(id) => document.querySelector(`#${id} .tpw-dom`) && !document.querySelector(`#${id} .stage[aria-busy]`)", id)


def text(ed, id, nth=0):
    return ed.js("(a) => document.querySelectorAll(`#${a.id} .tpw-dom`)[a.nth].innerText", {'id': id, 'nth': nth})


def type_in(ed, id, word, nth=0):
    """Clicks into the first paragraph of an example and types there."""
    at = ed.js("""(a) => {
      const p = document.querySelectorAll(`#${a.id} .tpw-dom`)[a.nth].querySelector('p');
      p.scrollIntoView({ block: 'center' });
      const r = p.getBoundingClientRect();
      return [r.left + 60, r.top + 12];
    }""", {'id': id, 'nth': nth})
    ed.page.mouse.click(*at)
    ed.type(word)
    wait(ed, "(a) => document.querySelectorAll(`#${a.id} .tpw-dom`)[a.nth].innerText.includes(a.word)", {'id': id, 'nth': nth, 'word': word})


@test(backends=['wasm'])
def every_page_opens_at_every_width_and_in_both_colours(ed):
    with visit(ed) as go:
        for path in PAGES:
            for width in (390, 768, 1400):
                ed.page.set_viewport_size({'width': width, 'height': 900})
                go(path)
                eq(ed.js('document.documentElement.scrollWidth - innerWidth > 0'), False, f'{path} is wider than {width}')
                go.check()
            levels = ed.js("[...document.querySelectorAll('h1, h2, h3, h4')].filter((h) => !h.closest('.stage')).map((h) => Number(h.tagName[1]))")
            eq(levels.count(1), 1, path)
            assert levels[0] == 1 and all(b <= a + 1 for a, b in zip(levels, levels[1:])), (path, levels)
        ground = "getComputedStyle(document.body).backgroundColor"
        light = ed.js(ground)
        ed.page.select_option('#theme', 'dark')
        dark = ed.js(ground)
        assert light != dark
        go('')
        eq(ed.js(ground), dark, 'the choice is kept')
        ed.page.select_option('#theme', '')
        eq(ed.js(ground), light)


@test(backends=['wasm'])
def every_link_leads_somewhere(ed):
    out, base = site()
    ids = {}
    links = []
    with visit(ed) as go:
        for path in PAGES:
            url = go(path)
            ids[path] = set(ed.js("[...document.querySelectorAll('[id]')].map((e) => e.id)"))
            links += [(url, h) for h in ed.js("[...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href'))")]
    assert len(links) > 200, len(links)
    slug = re.compile(r'[^\w\- ]')
    for page, href in links:
        to, anchor = urldefrag(urljoin(page, href))
        if to.startswith(base):
            assert to[len(base):] in ids, f'{page} -> {href}'
            assert not anchor or unquote(anchor) in ids[to[len(base):]], f'{page} -> {href}'
            continue
        assert to.startswith(SOURCE), f'{page} -> {href}'
        kind, _, file = to[len(SOURCE):].lstrip('/').partition('/main/')
        if not kind:
            continue
        there = os.path.join(REPO, file)
        assert os.path.isdir(there) if kind == 'tree' else kind == 'blob' and os.path.isfile(there), f'{page} -> {href}'
        if anchor:
            with open(there) as f:
                names = [slug.sub('', h.strip().lower()).replace(' ', '-') for h in re.findall(r'^#+ (.*)$', f.read(), re.M)]
            assert anchor in names, f'{page} -> {href}'


def words_of_markdown(path):
    """What a reader of the file sees, without the spaces, and the names GitHub gives its headings."""
    with open(path) as f:
        lines = f.read().split('\n')
    said, names, fence = [], [], None
    for line in lines:
        if line.startswith('```'):
            fence = None if fence is not None else line[3:]
            continue
        if fence is not None:
            said += [] if fence == 'mermaid' else [line]
            continue
        if re.match(r'^\|[-|]+\|$', line):
            continue
        heading = re.match(r'^#+ (.*)$', line)
        # Code keeps its stars and brackets. Everything else loses its marks.
        rest = re.sub(r'^(#+ |- |\d+\. |\|)|\|$', '', line).replace('\\|', '\0')
        parts = re.split(r'(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)', rest)
        for i in range(0, len(parts), 3):
            part = re.sub(r'\[((?:[^\[\]]|\[[^\]]*\])*)\]\([^)]*\)', r'\1', parts[i].replace('|', ' '))
            parts[i] = html.unescape(re.sub(r'\\([!-/:-@\[-`{-~])', r'\1', part.replace('**', '')))
        del parts[1::3]
        plain = ''.join(parts).replace('\0', '|')
        said.append(plain)
        if heading:
            names.append(re.sub(r'[^\w\- ]', '', plain.lower()).replace(' ', '-'))
    return re.sub(r'\s', '', ''.join(said)), names


@test(backends=['wasm'])
def the_guides_say_what_the_files_say(ed):
    with visit(ed) as go:
        for guide in GUIDES:
            go(f'docs/{guide}.html')
            said, names = words_of_markdown(os.path.join(REPO, 'docs', f'{guide}.md'))
            eq(ed.js("[...document.querySelectorAll('main :is(h1, h2, h3)')].map((h) => h.id)"), names)
            # The list of the headings stands beside the text and not in it.
            listed = ed.js("[...document.querySelectorAll('.contents a')].map((a) => a.textContent.replace(/\\s/g, ''))")
            top = ed.js("[...document.querySelectorAll('main h2')].map((h) => h.textContent.replace(/\\s/g, ''))")
            assert set(top) <= set(listed), (top, listed)
            shown = ed.js("""(() => {
              const main = document.querySelector('main').cloneNode(true);
              for (const e of main.querySelectorAll('.copy, .anchor, .end, svg')) e.remove();
              return main.textContent.replace(/\\s/g, '');
            })()""")
            said = said.replace(''.join(top), '', 1)
            at = next((i for i, (a, b) in enumerate(zip(shown, said)) if a != b), min(len(shown), len(said)))
            eq(shown[at:at + 80], said[at:at + 80], guide)


@test(backends=['wasm'])
def each_example_starts_near_the_view_takes_text_and_starts_afresh(ed):
    with visit(ed) as go:
        go('')
        wait(ed, "document.querySelectorAll('#full .tpw-dom').length")
        eq(ed.js('document.activeElement === document.body'), True, 'nothing takes the focus')
        eq(ed.js("document.querySelectorAll('#files .tpw-dom, #plugin .tpw-dom, #bare .tpw-dom').length"), 0, 'not before it is near')
        for id in EXAMPLES:
            start(ed, id)
            before = text(ed, id)
            type_in(ed, id, 'Qwerty')
            ed.page.click(f'#{id} .again')
            wait(ed, "(id) => { const t = document.querySelector(`#${id} .tpw-dom`)?.innerText; return t && !t.includes('Qwerty'); }", id)
            start(ed, id)
            eq(text(ed, id), before, id)
            go.check()


@test(backends=['wasm'])
def an_example_that_starts_takes_neither_the_caret_nor_the_page(ed):
    with visit(ed) as go:
        go('')
        start(ed, 'together')
        # Not type_in, whose clicks and scrolling would hide what the others do.
        ed.js("document.querySelector('#together .tpw-dom').focus()")
        ed.press('Mod+a')
        at = ed.js('scrollY')
        for again in ('versions', 'review', 'full', 'files'):
            ed.js("(id) => document.querySelector(`#${id} .again`).click()", again)
            # It gives the focus to its button at the end, as after a click.
            for i in range(5):
                eq(ed.js("getSelection().anchorNode.parentElement.closest('.example')?.id"), 'together', again)
                time.sleep(0.05)
            wait(ed, "(id) => !document.querySelector(`#${id} .again`).disabled", again)
            eq(ed.js("getSelection().anchorNode.parentElement.closest('.example')?.id"), 'together', again)
            # The text above ends in a part of a pixel, which the browsers round.
            assert abs(ed.js('scrollY') - at) <= 1, (again, at, ed.js('scrollY'))


@test(backends=['wasm'])
def the_code_shown_is_the_code_that_runs(ed):
    out, _ = site()
    with visit(ed) as go:
        go('')
        shown = ed.js("[...document.querySelectorAll('.example .code')].map((c) => [c.closest('.example').id, c.querySelector('.file').textContent, c.querySelector('pre').textContent])")
        eq({(id, file) for id, file, _ in shown} >= {(id, f'site/examples/{name}.js') for id, name in EXAMPLES.items()}, True)
        for _, file, code in shown:
            for folder in (out, REPO):
                with open(os.path.join(folder, file)) as f:
                    eq(code, f.read().rstrip('\n'), file)


@test(backends=['wasm'])
def two_people_get_each_others_text_also_after_being_offline(ed):
    same = "document.querySelector('#together .status').textContent.includes('the same')"
    with visit(ed) as go:
        go('')
        start(ed, 'together')
        type_in(ed, 'together', 'Fromana', 0)
        wait(ed, "document.querySelectorAll('#together .tpw-dom')[1].innerText.includes('Fromana')")
        wait(ed, same)
        ed.page.click('#together section:nth-of-type(2) [role=switch]')
        type_in(ed, 'together', 'Frombenoffline', 1)
        type_in(ed, 'together', 'Moreofana', 0)
        time.sleep(1.5)
        assert 'Frombenoffline' not in text(ed, 'together', 0) and 'Moreofana' not in text(ed, 'together', 1)
        eq(ed.js(same), False)
        ed.page.click('#together section:nth-of-type(2) [role=switch]')
        wait(ed, same)
        eq(text(ed, 'together', 0), text(ed, 'together', 1))
        assert 'Frombenoffline' in text(ed, 'together') and 'Moreofana' in text(ed, 'together')
        eq(ed.js("document.querySelectorAll('#together .tpw-remote-caret').length"), 2)


@test(backends=['wasm'])
def suggestions_versions_and_the_plugin_do_what_the_page_says(ed):
    with visit(ed) as go:
        go('')
        start(ed, 'full')
        eq(ed.js("document.querySelector('#full .tpw-math').textContent.includes('\\\\')"), False, 'the formula is one')
        start(ed, 'review')
        wait(ed, "document.querySelectorAll('#review .tpw-dom ins').length === 3")
        ed.page.click('#review .tpw-sug-card:has-text("for prams") button:text-is("Accept")')
        wait(ed, "document.querySelectorAll('#review .tpw-dom ins').length === 2")
        assert 'for prams and wheelchairs' in text(ed, 'review')

        start(ed, 'versions')
        ed.page.click('#versions .tpw-versions-item:has-text("First try")')
        wait(ed, "[...document.querySelectorAll('#versions .tpw-dom')].some((d) => d.innerText.includes('15 g salt'))")
        ed.page.click('#versions button:text-is("Go back to this version")')
        wait(ed, "document.querySelectorAll('#versions .tpw-dom').length === 1 && document.querySelector('#versions .tpw-dom').innerText.includes('15 g salt')")
        ed.page.click('#versions button:text-is("Undo")')
        wait(ed, "document.querySelector('#versions .tpw-dom').innerText.includes('sunflower')")

        start(ed, 'plugin')
        ed.page.click('#plugin button:text-is("Fill in the blanks")')
        wait(ed, "document.querySelector('#plugin .tpw-dom').innerText.includes('Dear Ada')")


@test(backends=['wasm'])
def the_sample_is_saved_and_opened_again(ed):
    with visit(ed) as go:
        go('')
        start(ed, 'files')
        before = text(ed, 'files')
        for kind, ending in (('Word', 'docx'), ('Markdown', 'md'), ('HTML', 'html')):
            ed.page.click('#files button:text-is("File")')
            with ed.page.expect_download() as info:
                ed.page.click(f'.tpw-file-menu button:has-text("Export as {kind}")')
            with open(info.value.path(), 'rb') as f:
                data = f.read()
            type_in(ed, 'files', 'Changed')
            ed.page.set_input_files('#files input[type=file]', {'name': f'sample.{ending}', 'mimeType': 'application/octet-stream', 'buffer': data})
            wait(ed, "!document.querySelector('#files .tpw-dom').innerText.includes('Changed')")
            eq(text(ed, 'files').split(), before.split(), kind)


@test(backends=['wasm'])
def the_keys_of_the_browser_are_its_own_outside_an_editor(ed):
    opened = "[...document.querySelectorAll('.tpw-find')].filter((e) => !e.hidden).length"
    with visit(ed) as go:
        go('')
        for id in EXAMPLES:
            start(ed, id)
        ed.js("(() => { document.activeElement.blur(); addEventListener('keydown', (e) => { window.__kept = !e.defaultPrevented; e.preventDefault(); }); })()")
        ed.press('Mod+f')
        eq(ed.js(opened), 0)
        type_in(ed, 'bare', 'x')
        ed.press('Mod+f')
        eq(ed.js(opened), 1)


@test(backends=['wasm'])
def the_keyboard_alone_gets_through_the_page(ed):
    with visit(ed) as go:
        go('')
        for id in EXAMPLES:
            start(ed, id)
        before = [text(ed, id) for id in EXAMPLES]
        ed.js("document.querySelector('.top .name').focus()")
        reached = set()
        for _ in range(300):
            ed.press('Tab')
            here, writing = ed.js("(() => { const e = document.activeElement; return [e.closest('section[id], .about')?.id ?? '', e.matches('.tpw-dom')]; })()")
            reached.add(here)
            if writing:
                ed.press('Escape')
            if ed.js("document.activeElement.matches('.about a')"):
                break
        else:
            raise AssertionError(f'never past {reached}')
        assert reached >= set(EXAMPLES), reached
        eq([text(ed, id) for id in EXAMPLES], before, 'the keys changed no text')
        ed.js("document.querySelector('#bare .tpw-dom').focus()")
        ed.press('Tab')
        assert '\t' in ed.js("document.querySelector('#bare .tpw-dom').textContent")


@test(backends=['wasm'])
def from_inside_an_example_only_that_is_printed(ed):
    def paper(id):
        ed.js("(id) => id ? document.querySelector(`#${id} .tpw-dom`).focus() : document.activeElement.blur()", id)
        return pdf.page_texts(ed.page.pdf(prefer_css_page_size=True))

    title = 'Three days on the coast path'
    with visit(ed) as go:
        go('')
        for id in EXAMPLES:
            start(ed, id)
        full = paper('full')
        # Firefox prints no headers and footers.
        assert FIREFOX or all(title in p and f'Page {i + 1} of {len(full)}' in p for i, p in enumerate(full)), full
        assert not any('The full editor' in p or 'Minutes' in p for p in full), full
        files = paper('files')
        assert 'Minutes, 4 March' in files[0] and not any(title in p or 'Page 1' in p for p in files), files
        whole = paper(None)
        assert 'The full editor' in whole[0] and any('Minutes, 4 March' in p for p in whole), whole
        eq(sum(title in p for p in whole), 1, 'its header is not on the other pages')
        eq({tuple(round(n) for n in size) for size in pdf.page_sizes(ed.page.pdf(prefer_css_page_size=True, format='Letter'))}, {(216, 279)}, 'nor its paper')


run()
