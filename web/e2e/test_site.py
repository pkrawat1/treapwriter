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
from firefox import Unsupported
from harness import FIREFOX, eq, run, test

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SOURCE = 'https://github.com/pkrawat1/treapwriter'
SUB = '/treapwriter/'
GUIDES = ['usage', 'plugins', 'internals']
PAGES = ['', 'docs/'] + [f'docs/{g}.html' for g in GUIDES]
EXAMPLES = {'full': 'full', 'together': 'collab', 'review': 'review', 'versions': 'versions', 'files': 'files', 'plugin': 'plugin', 'bare': 'bare'}
# On the page of docs/plugins.md, by the heading that each is under.
LIVE = {
    'try-first': 'A first plugin', 'try-add': 'Add it and take it out', 'try-hooks': 'Hooks', 'try-change': 'Change the document',
    'try-toolbar': 'Toolbar buttons and menus', 'try-decorations': 'Decorations', 'try-attributes': 'Your own attributes',
    'try-atoms': 'Atoms', 'try-cleanup': 'Clean up', 'try-plugin': 'A complete example',
}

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
            # The live examples are not in the file.
            ed.js("document.querySelectorAll('.live').forEach((e) => e.remove())")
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


# --- the live examples of the guide to plugins

DATE = 'new Date().toDateString()'


# A reader scrolls with a wheel, a finger or a key. Without one an editor that
# was typed in during a scroll holds the page at its caret.
def click_behind(ed, id, words):
    """Puts the caret behind the last word of the paragraph that has `words`."""
    at = ed.js("""(a) => {
      const p = [...document.querySelectorAll(`#${a.id} .tpw-dom p`)].find((p) => p.textContent.includes(a.words));
      document.dispatchEvent(new WheelEvent('wheel'));
      p.scrollIntoView({ block: 'center' });
      const r = p.getBoundingClientRect();
      return [r.right - 3, r.bottom - 8];
    }""", {'id': id, 'words': words})
    ed.page.mouse.click(*at)
    wait(ed, "(id) => document.activeElement.matches(`#${id} .tpw-dom`)", id)


def select_word(ed, id, word):
    at = ed.js("""(a) => {
      const walk = document.createTreeWalker(document.querySelector(`#${a.id} .tpw-dom`), NodeFilter.SHOW_TEXT);
      while (!walk.nextNode().data.includes(a.word));
      const range = document.createRange();
      const from = walk.currentNode.data.indexOf(a.word);
      range.setStart(walk.currentNode, from);
      range.setEnd(walk.currentNode, from + a.word.length);
      document.dispatchEvent(new WheelEvent('wheel'));
      walk.currentNode.parentElement.scrollIntoView({ block: 'center' });
      const r = range.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    }""", {'id': id, 'word': word})
    ed.page.mouse.dblclick(*at)
    wait(ed, "(word) => String(getSelection()).trim() === word", word)


def press_button(ed, id, name):
    ed.page.click(f'#{id} .here button:text-is("{name}")')


def painted(ed, name):
    return ed.js("(name) => [...CSS.highlights].filter(([n]) => n.endsWith(name)).flatMap(([, h]) => [...h].map(String))", f'-{name}')


def try_first(ed, id):
    click_behind(ed, id, 'Today is')
    ed.press('Mod+Shift+Alt+d')
    wait(ed, f"document.querySelector('#try-first .tpw-dom').textContent.trim() === 'Today is ' + {DATE}")


def try_add(ed, id):
    before = text(ed, id)
    for _ in range(2):
        click_behind(ed, id, 'Today is')
        ed.press('Mod+Shift+Alt+d')
        eq(text(ed, id), before, 'not there yet')
        press_button(ed, id, 'Add the plugin')
        ed.press('Mod+Shift+Alt+d')
        wait(ed, f"document.querySelector('#try-add .tpw-dom').textContent.includes({DATE})")
        ed.press('Mod+z')
        eq(text(ed, id), before)
        press_button(ed, id, 'Take the plugin out')


def try_hooks(ed, id):
    click_behind(ed, id, 'From here')
    ed.type('=>')
    wait(ed, "document.querySelector('#try-hooks .tpw-dom').textContent.trim() === 'From here it follows ⇒'")
    ed.press('Backspace')
    wait(ed, "document.querySelector('#try-hooks .tpw-dom').textContent.trim() === 'From here it follows =>'")


def try_change(ed, id):
    bold = "[...document.querySelectorAll('#try-change .tpw-dom strong')].map((e) => e.textContent).join()"
    press_button(ed, id, 'Run the code')
    eq(ed.js(bold), 'these words', 'without a selection')
    ed.press('Mod+z')
    eq(ed.js(bold), '')
    select_word(ed, id, 'button')
    press_button(ed, id, 'Run the code')
    eq(ed.js(bold), 'button')
    ed.press('Mod+z')
    eq(ed.js(bold), '')


def try_toolbar(ed, id):
    click_behind(ed, id, 'Received on')
    ed.page.click(f'#{id} .tpw-tb-more')
    ed.page.click(f'#{id} [data-cmd=today]')
    wait(ed, f"document.querySelector('#try-toolbar .tpw-dom').textContent.trim() === 'Received on ' + {DATE}")
    press_button(ed, id, 'Take the Date button out')
    eq(ed.js("document.querySelectorAll('#try-toolbar [data-cmd=today]').length"), 0)


def try_decorations(ed, id):
    eq(painted(ed, 'todo'), ['TODO', 'TODO'])
    click_behind(ed, id, 'introduction')
    ed.type(' TOD')
    eq(len(painted(ed, 'todo')), 2)
    ed.type('O')
    wait(ed, "[...CSS.highlights].filter(([n]) => n.endsWith('-todo')).flatMap(([, h]) => [...h]).length === 3")
    ed.press('Backspace')
    wait(ed, "[...CSS.highlights].filter(([n]) => n.endsWith('-todo')).flatMap(([, h]) => [...h]).length === 2")


def try_attributes(ed, id):
    select_word(ed, id, 'loan')
    press_button(ed, id, 'Run the code')
    eq(ed.js("""['[data-x-term=t1]', '[data-x-id="7"]'].map((s) => document.querySelector(`#try-attributes .tpw-dom ${s}`).textContent)"""), ['loan', 'A mortgage is a loan for a house.'])
    drawn = ed.js("['[data-x-term]', '[data-x-id]'].map((s) => getComputedStyle(document.querySelector(`#try-attributes .tpw-dom ${s}`))).map((s) => [s.borderBottomStyle, s.boxShadow])")
    assert drawn[0][0] == 'solid' and drawn[1][1] != 'none', drawn
    html = ed.js("document.querySelector('#try-attributes .html').textContent")
    assert 'data-x-term="t1"' in html and 'data-x-id="7"' in html, html


def try_atoms(ed, id):
    ed.page.click('#try-atoms .tpw-dom button')
    wait(ed, "document.querySelector('#try-atoms .tpw-dom button').textContent === 'Tea? (1)'")
    r = ed.js("(() => { const r = document.querySelector('#try-atoms .tpw-dom button').getBoundingClientRect(); return [r.right + 40, r.top + r.height / 2]; })()")
    ed.page.mouse.click(*r)
    ed.press('Enter')
    ed.type('poll: Coffee')
    eq(ed.js("document.querySelectorAll('#try-atoms .tpw-dom button').length"), 1)
    ed.type('?')
    wait(ed, "[...document.querySelectorAll('#try-atoms .tpw-dom button')].map((b) => b.textContent).join() === 'Tea? (1),Coffee? (0)'")


def try_cleanup(ed, id):
    says = "document.querySelector('#try-cleanup output').textContent"
    press_button(ed, id, 'Try to leave')
    eq(ed.js(says), 'The browser would leave without a word.', 'nothing was typed')
    click_behind(ed, id, 'Nobody')
    ed.type(' More')
    press_button(ed, id, 'Try to leave')
    eq(ed.js(says), 'The browser would ask first.')
    press_button(ed, id, 'Take the plugin out')
    press_button(ed, id, 'Try to leave')
    eq(ed.js(says), 'The browser would leave without a word.')
    click_behind(ed, id, 'Nobody')


def try_plugin(ed, id):
    eq(painted(ed, 'blank'), ['[[guest]]', '[[day]]', '[[guest]]'])
    select_word(ed, id, 'whether')
    ed.press('Mod+Shift+Alt+b')
    wait(ed, "document.querySelector('#try-plugin .tpw-dom').textContent.includes('[[whether]]')")
    press_button(ed, id, 'Fill in the blanks')
    wait(ed, "document.querySelector('#try-plugin .tpw-dom').textContent.includes('We meet on Friday')")
    press_button(ed, id, 'Take the plugin out')
    wait(ed, "[...CSS.highlights].filter(([n]) => n.endsWith('-blank')).flatMap(([, h]) => [...h]).length === 0")


def plugins_page(ed, go):
    go('docs/plugins.html')
    eq(ed.js("[...document.querySelectorAll('.live')].map((e) => e.id)"), list(LIVE))


@test(backends=['wasm'])
def each_live_example_does_what_it_says_and_starts_afresh(ed):
    with visit(ed) as go:
        for width in (1400, 390):
            ed.page.set_viewport_size({'width': width, 'height': 900})
            plugins_page(ed, go)
            for id in LIVE:
                start(ed, id)
                before = text(ed, id)
                globals()[id.replace('-', '_')](ed, id)
                ed.press('Mod+a')
                ed.type('Qwerty')
                eq(text(ed, id).strip(), 'Qwerty', id)
                ed.page.click(f'#{id} .again')
                wait(ed, "(id) => { const t = document.querySelector(`#${id} .tpw-dom`)?.innerText; return t && !t.includes('Qwerty'); }", id)
                start(ed, id)
                eq(text(ed, id), before, id)
                eq(ed.js("(id) => document.querySelectorAll(`#${id} .tpw-editor`).length", id), 1)
                go.check()
            # Each does it a second time, in the editor that started afresh.
            for id in LIVE:
                start(ed, id)
                globals()[id.replace('-', '_')](ed, id)
            eq(ed.js('document.documentElement.scrollWidth - innerWidth > 0'), False, 'wider than the window')


@test(backends=['wasm'])
def the_live_examples_start_near_the_view_and_move_nothing(ed):
    places = "[...document.querySelectorAll('main > *, .live > *')].map((e) => Math.round(e.getBoundingClientRect().top + scrollY))"
    with visit(ed) as go:
        for width in (390, 768, 1400):
            ed.page.set_viewport_size({'width': width, 'height': 900})
            plugins_page(ed, go)
            eq(ed.js("document.querySelectorAll('#try-toolbar .tpw-dom, #try-atoms .tpw-dom, #try-plugin .tpw-dom').length"), 0, 'not before it is near')
            before = ed.js(places)
            for id in LIVE:
                start(ed, id)
            # Firefox rounds a place anew when the page has scrolled.
            moved = [(a, b) for a, b in zip(before, ed.js(places), strict=True) if abs(a - b) > 1]
            eq(moved, [], f'at {width}')
            eq(ed.js('document.activeElement === document.body && !getSelection().rangeCount'), True, 'nothing takes the focus')

        # One that starts while the reader writes in another.
        plugins_page(ed, go)
        start(ed, 'try-hooks')
        click_behind(ed, 'try-hooks', 'From here')
        at = ed.js('scrollY')
        for id in LIVE:
            if id == 'try-hooks':
                continue
            ed.js("(id) => document.querySelector(`#${id} .again`).click()", id)
            wait(ed, "(id) => document.querySelector(`#${id} .tpw-dom`) && !document.querySelector(`#${id} .stage[aria-busy]`)", id)
            eq(ed.js("getSelection().anchorNode.parentElement.closest('.example')?.id"), 'try-hooks', id)
            assert abs(ed.js('scrollY') - at) <= 1, (id, at, ed.js('scrollY'))


@test(backends=['wasm'])
def the_code_of_the_guide_is_the_code_that_runs(ed):
    out, _ = site()
    with open(os.path.join(REPO, 'docs/plugins.md')) as f:
        guide = f.read()
    with visit(ed) as go:
        plugins_page(ed, go)
        # What stands right above each of them, under its heading.
        shown = ed.js("""[...document.querySelectorAll('.live')].map((e) => {
          let h = e;
          while (h.tagName !== 'H2') h = h.previousElementSibling;
          return [e.id, h.firstChild.textContent.trim(), e.previousElementSibling.querySelector('pre')?.textContent, e.querySelector('.stage').dataset.example];
        })""")
        eq({id: heading for id, heading, _, _ in shown}, LIVE)
        for id, _, code, module in shown:
            if id == 'try-plugin':
                eq(module, 'examples/plugin')
                continue
            assert f'\n{code}\n```\n' in guide, id
            with open(os.path.join(out, 'site', f'{module}.js')) as f:
                runs = f.read()
            assert '{{' not in runs, runs
            if id == 'try-first':
                code = re.search(r'<script type="module">\n(.*)\n</script>', code, re.S)[1].replace("'/web/", "'../../web/")
            # The module may do something of its own between two lines.
            lines = iter(runs.split('\n'))
            for line in code.split('\n'):
                assert line in lines, f'{id} does not run {line!r}'
        # The complete example is in a file, which its editor loads.
        listing = ed.js("[...document.querySelectorAll('#try-plugin .code')].map((c) => [c.querySelector('.file').textContent, c.querySelector('pre').textContent])")
        eq([file for file, _ in listing], ['site/examples/plugin.js', 'examples/plugin/blanks.js'])
        for file, code in listing:
            with open(os.path.join(out, file)) as f:
                eq(code, f.read().rstrip('\n'), file)


@test(backends=['wasm'])
def code_and_live_examples_that_do_not_fit_stop_the_build(ed):
    # A copy of what the build reads, the rest of the repository as it is.
    with tempfile.TemporaryDirectory() as copy:
        for name in os.listdir(REPO):
            if name in ('docs', 'site', 'scripts'):
                shutil.copytree(os.path.join(REPO, name), os.path.join(copy, name))
            elif not name.startswith('.git'):
                os.symlink(os.path.join(REPO, name), os.path.join(copy, name))
        guide = os.path.join(copy, 'docs/plugins.md')
        with open(guide) as f:
            good = f.read()

        def build(text):
            with open(guide, 'w') as f:
                f.write(text)
            done = subprocess.run(['node', os.path.join(copy, 'scripts/build-site.mjs'), os.path.join(copy, 'out')], capture_output=True, text=True)
            return done.returncode, done.stderr

        eq(build(good), (0, ''))
        hooks = re.search(r"```js\ned\.view\.use\(\{\n  name: 'arrows'.*?\n```\n", good, re.S)[0]
        for bad, says in (
            (good.replace('## Hooks', '## More hooks'), 'the code under "More hooks" in docs/plugins.md has no example in site/live.mjs'),
            (good.replace(hooks, ''), 'site/live.mjs expects one block of code under "Hooks" in docs/plugins.md, and there are 0'),
            (good.replace(hooks, f'{hooks}\nAnd again:\n\n{hooks}'), 'site/live.mjs expects one block of code under "Hooks" in docs/plugins.md, and there are 2'),
            (re.sub(r'## Clean up\n.*?(?=## Words)', '', good, flags=re.S), 'site/live.mjs has an example for "Clean up", and docs/plugins.md has no such heading'),
            (good.replace('const removeButton', 'const takeOut'), 'site/live.mjs expects the name "removeButton" in the code under "Toolbar buttons and menus"'),
            (good.replace('\nremove();\n', '\nif (remove) remove();\n'), 'site/live/add.js looks for a line that starts with "remove();" in the code under "Add it and take it out"'),
            (good.replace('<script type="module">', '<script>'), 'the page under "A first plugin" in docs/plugins.md has no script of type module'),
            (good.replace('[examples/plugin/blanks.js](../examples/plugin/blanks.js)', 'blanks.js'), 'site/live.mjs expects a link to examples/plugin/blanks.js under "A complete example"'),
        ):
            assert bad != good, says
            code, err = build(bad)
            assert code != 0 and f'build-site: {says}' in err, (says, code, err)


@test(backends=['wasm'])
def the_browser_asks_before_it_leaves_only_as_long_as_the_plugin_is_in(ed):
    if FIREFOX:
        raise Unsupported('a Firefox under WebDriver never asks')
    asked = []

    def stay(dialog):
        asked.append(dialog.type)
        dialog.dismiss()

    with visit(ed) as go:
        plugins_page(ed, go)
        start(ed, 'try-cleanup')
        ed.page.on('dialog', stay)
        type_in(ed, 'try-cleanup', 'Qwerty')
        ed.js("setTimeout(() => { location.href = 'usage.html'; })")
        end = time.time() + 10
        while not asked:
            assert time.time() < end, 'it never asked'
            ed.page.wait_for_timeout(50)
        eq(asked, ['beforeunload'])
        assert 'Qwerty' in text(ed, 'try-cleanup')
        press_button(ed, 'try-cleanup', 'Take the plugin out')
        go('docs/usage.html')
        eq(asked, ['beforeunload'])


@test(backends=['wasm'])
def the_live_examples_leave_the_keys_and_the_paper_of_the_page_alone(ed):
    opened = "[...document.querySelectorAll('.tpw-find')].filter((e) => !e.hidden).length"
    with visit(ed) as go:
        plugins_page(ed, go)
        for id in LIVE:
            start(ed, id)
        before = [text(ed, id) for id in LIVE]
        ed.js("document.querySelector('.contents a').focus()")
        reached = set()
        for _ in range(400):
            ed.press('Tab')
            here, writing = ed.js("(() => { const e = document.activeElement; return [e.closest('.live')?.id ?? '', e.matches('.tpw-dom')]; })()")
            reached.add(here)
            if writing:
                ed.press('Escape')
            if ed.js("document.activeElement.matches('.end a')"):
                break
        else:
            raise AssertionError(f'never past {reached}')
        assert reached >= set(LIVE), reached
        eq([text(ed, id) for id in LIVE], before, 'the keys changed no text')

        ed.js("(() => { document.activeElement.blur(); addEventListener('keydown', (e) => { if (e.key === 'f') e.preventDefault(); }); })()")
        ed.press('Mod+f')
        eq(ed.js(opened), 0)
        click_behind(ed, 'try-decorations', 'title')
        ed.press('Mod+f')
        eq(ed.js(opened), 1)
        ed.press('Escape')

        ed.js("document.querySelector('#try-decorations .tpw-dom').focus()")
        paper = ''.join(pdf.page_texts(ed.page.pdf(prefer_css_page_size=True)))
        assert 'figures of March' in paper and 'A first plugin' not in paper and 'Received on' not in paper, paper
        ed.js('document.activeElement.blur()')
        paper = ''.join(pdf.page_texts(ed.page.pdf(prefer_css_page_size=True)))
        assert 'A first plugin' in paper and 'What may change' in paper, paper
        assert 'figures of March' not in paper and 'Start afresh' not in paper and 'Try it.' not in paper, paper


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
