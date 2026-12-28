"""The example plugin of docs/plugins.md, on its own page in examples/plugin."""
import functools
import os
import threading

import serve
from harness import eq, run, test

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TEXT = "ed.view.textBlocks(0, ed.editor.len()).map((b) => b.text)"
PAINTED = "[...CSS.highlights].filter(([name]) => name.endsWith('-blank')).flatMap(([, h]) => [...h].map(String))"


# The page takes the core itself, so there is no mock to run it on. It is
# outside web/, which is all that run.sh serves.
@test(backends=['wasm'])
def the_example_plugin_works_and_comes_out_again(ed):
    server = serve.Server(('127.0.0.1', 0), functools.partial(serve.QuietHandler, directory=REPO))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        ed.page.goto(f'http://127.0.0.1:{server.server_port}/examples/plugin/index.html')
        ed.page.wait_for_function('window.ed')
        before = ed.js(TEXT)
        ed.page.wait_for_function(f"{PAINTED}.join() === '[[guest]],[[day]],[[guest]]'")

        for insert in (lambda: ed.press('Mod+Shift+Alt+b'), lambda: ed.page.click('[data-cmd=blank]')):
            ed.js("""(() => {
              const { pos, text } = ed.view.textBlocks(0, ed.editor.len()).at(-1);
              ed.focus();
              ed.view.setSelection(pos + text.indexOf('come'), pos + text.indexOf('come') + 4);
            })()""")
            insert()
            assert ed.js(TEXT)[-1].endswith('can [[come]].'), ed.js(TEXT)
            eq(ed.js('String(getSelection())'), 'come')
            ed.press('Mod+z')
            eq(ed.js(TEXT), before)

        ed.page.click('#fill')
        eq(ed.js(TEXT)[1:], ['Dear Ada,', 'We meet on Friday. Please tell us, Ada, whether you can come.'])
        ed.press('Mod+z')
        eq(ed.js(TEXT), before, 'one undo step')

        ed.js("ed.view.setMode('suggest')")
        ed.page.click('#fill')
        assert '<del' in ed.js('ed.getHTML()') and '>Ada</ins>' in ed.js('ed.getHTML()'), ed.js('ed.getHTML()')
        ed.page.wait_for_function(f'{PAINTED}.length === 0')
        filled = ed.js(TEXT)
        ed.page.click('#fill')
        eq(ed.js(TEXT), filled, 'what is struck out is not filled again')

        ed.page.click('#remove')
        eq(ed.js("document.querySelectorAll('[data-cmd=blank]').length"), 0)
    finally:
        server.shutdown()
        server.server_close()


run()
