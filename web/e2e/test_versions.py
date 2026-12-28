"""Version history: versions made while writing, the panel, and an earlier
version in the place of the text (src/dom/versions-ui.js)."""
from harness import test, eq, run, MOD
from test_collab import leaf, open_collab, place, texts, wait_converged
from test_embed import mount, open_page
from test_export import wait_frames

ITEMS = "[...document.querySelectorAll('.tpw-versions-item')].map((e) => e.querySelector('.tpw-versions-main').textContent)"
VISIBLE = "(s) => [...document.querySelectorAll(s)].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden').length"
SHOWN = "tpw.ed.ui.versions.shown?.leaves.map((r) => r.text) ?? null"


def wait_versions(ed, n, ui='tpw.ed.ui'):
    ed.page.wait_for_function(f'{ui}.versions.keeper.list?.length === {n}')


def written(ed, *names):
    """A document with a named version for each of `names`, whose first line is
    that name, over the one it was opened with. `now` was written since."""
    ed.open('versionPause=600000')
    for name in names:
        ed.js("""async (name) => {
          const v = tpw.view;
          const r = v.leaves[0];
          v.command((ctx) => { ctx.editor.applyEdit(r.start, r.start + r.len, name, 1, ctx.now()); return { anchor: r.start }; });
          await tpw.ed.ui.versions.save(name);
        }""", name)
    ed.caret(names[-1], None)
    ed.type(' now')


def menu(ed):
    if not ed.page.locator('[data-cmd=break]').is_visible():
        ed.page.click('[data-cmd=more]')
    ed.page.click('[data-cmd=break]')


def choose(ed, name):
    ed.page.locator('.tpw-versions-item', has_text=name).first.click()
    ed.page.wait_for_function("(name) => tpw.ed.ui.versions.shown && tpw.ed.ui.versions.version.name === name", arg=name)


@test
def versions_are_made_by_themselves(ed):
    ed.open('versionPause=250')
    wait_versions(ed, 1)
    ed.caret('This page', 0)
    ed.type('Written now. ')
    eq(ed.js('tpw.ed.ui.versions.keeper.list.length'), 1, 'not at once')
    wait_versions(ed, 2)
    eq(ed.js('tpw.ed.ui.versions.keeper.list[0].people'), [{'id': 1, 'name': 'Alice'}])
    eq(ed.js('tpw.editor.canUndo()'), True)
    ed.press('Mod+z')
    eq(ed.leaf('This page')['text'][:9], 'This page', 'no version is a step to undo')


@test
def from_the_menu_to_an_old_one_and_back(ed):
    written(ed, 'First', 'Second')
    ed.page.click('#file-btn')
    ed.page.locator('.tpw-file-menu [role=menuitem]', has_text='Version history...').click()
    eq(ed.js(ITEMS)[:3], ['The document now', 'Second', 'First'])
    choose(ed, 'First')
    eq(ed.js(SHOWN)[0], 'First')
    assert 'First' in ed.page.locator('.tpw-version-title').inner_text()
    eq(ed.page.locator('#editor').is_visible(), False)
    # Nothing reaches either text.
    ed.page.locator('.tpw-version .tpw-dom p').first.click()
    ed.type('nothing')
    ed.press('Backspace')
    ed.press('Mod+z')
    eq([ed.js(SHOWN)[0], ed.leaf('Second')['text']], ['First', 'Second now'])
    eq(ed.js("[...document.querySelectorAll('#undo-btn, #redo-btn, #table-btn, #comment-btn, [data-cmd=bold], .tpw-mode-select')].every((b) => b.disabled)"), True)
    choose(ed, 'Second')
    eq(ed.js(SHOWN)[0], 'Second')
    eq(ed.page.locator('.tpw-version .tpw-dom').count(), 1)
    ed.page.click('.tpw-version-back')
    eq(ed.js(SHOWN), None)
    eq(ed.js("document.activeElement === tpw.view.root && !tpw.view.readOnly"), True)
    ed.type('!')
    eq(ed.leaf('Second')['text'], 'Second now!', 'the caret is where it was')
    ed.press('Mod+z')
    assert ed.leaf('Second')['text'] in ('Second', 'Second now'), 'the undo history as well'


@test
def by_keyboard(ed):
    written(ed, 'First', 'Second')
    ed.press('Mod+Shift+Alt+h')
    said = "document.activeElement.getAttribute('aria-label')"
    eq(ed.js(said), 'The document now')
    ed.press('ArrowDown')
    assert ed.js(said).startswith('Second, ') and ed.js(said).endswith(', Alice'), ed.js(said)
    ed.press('End')
    ed.press('ArrowUp')
    ed.press('Enter')
    ed.page.wait_for_function('tpw.ed.ui.versions.shown')
    assert ed.js(said).startswith('First'), 'the arrows go on from here'
    eq(ed.js("[...document.querySelectorAll('.tpw-versions [aria-selected=true]')].map((e) => e.textContent)")[0][:5], 'First')
    assert 'Showing the version First' in ed.js("document.querySelector('.tpw-versions-status').textContent")
    # One stop for Tab in the list, then the text.
    eq(ed.js("document.querySelectorAll('.tpw-versions-list [tabindex=\"0\"]').length"), 1)
    ed.press('Escape')
    eq(ed.js(SHOWN), None)
    eq(ed.js('document.activeElement === tpw.view.root'), True)
    ed.press('Mod+Shift+Alt+h')
    ed.press('Escape')
    eq(ed.page.locator('.tpw-versions').is_visible(), False)
    ed.type('.')
    eq(ed.leaf('Second')['text'], 'Second now.')


@test
def names(ed):
    written(ed, 'First')
    ed.press('Mod+Shift+Alt+h')
    ed.page.click('.tpw-versions-save')
    ed.type('Sent to <b>Ann</b>')
    ed.press('Enter')
    ed.page.wait_for_function(f"{ITEMS}[1] === 'Sent to <b>Ann</b>'")
    choose(ed, 'First')
    ed.page.click('.tpw-version-name')
    ed.press('Mod+a')
    ed.type('Draft')
    ed.press('Enter')
    ed.page.wait_for_function(f"{ITEMS}[2] === 'Draft'")
    assert ed.page.locator('.tpw-version-title').inner_text().startswith('Draft')
    ed.page.click('.tpw-version-name')
    ed.press('Escape')
    eq(ed.js(f"[({SHOWN})[0], document.querySelectorAll('.tpw-versions-form').length]"), ['First', 0], 'Escape is for the field')


@test
def a_failing_store_is_told_of(ed):
    ed.open('versionPause=600000')
    ed.js("""(() => {
      const ui = tpw.ed.ui.versions;
      const bad = (id, content) => ({ id, time: id * 1000, name: 'v' + id, content });
      window.all = [bad(1, '{"v":1,'), bad(2, '{"v":9}'), bad(3, null)];
      window.down = true;
      ui.setStore({
        list: async () => { if (down) throw new Error('down'); return all.map(({ content, ...v }) => v); },
        load: (id) => { const { content } = all.find((v) => v.id === id); if (!content) throw new Error('gone'); return content; },
        save: async () => { throw new Error('full'); },
        rename: async () => { throw new Error('full'); },
      });
      ui.open();
    })()""")
    failed = '.tpw-versions > .tpw-versions-failed'
    ed.page.wait_for_function("document.querySelector('.tpw-versions-failed').textContent.includes('could not be read')")
    # In one go, as the save of the document as it was opened reads the list too.
    ed.js("window.down = false; document.querySelector('.tpw-versions-retry').click()")
    ed.page.wait_for_function(f'{ITEMS}.length === 4')
    # That save can have failed by now.
    eq('could not be read' in ed.page.locator(failed).inner_text(), False)
    before = ed.texts()
    for name, why in [('v1', 'damaged'), ('v2', 'newer release'), ('v3', 'could not be read')]:
        ed.page.locator('.tpw-versions-item', has_text=name).click()
        ed.page.wait_for_function("(why) => document.querySelector('.tpw-versions-failed').textContent.includes(why)", arg=why)
        eq([ed.js(SHOWN), ed.js('tpw.view.readOnly'), ed.texts()], [None, False, before], name)
    ed.page.click('.tpw-versions-save')
    ed.type('Mine')
    ed.press('Enter')
    ed.page.wait_for_function("document.querySelector('.tpw-versions-form [role=alert]').textContent")
    eq(ed.js("document.querySelector('.tpw-versions-form input').value"), 'Mine')


@test
def why_a_version_does_not_open_stays_to_be_read(ed):
    ed.open('versionPause=600000')
    ed.js("""(() => {
      tpw.ed.ui.versions.setStore({
        list: async () => [{ id: 1, time: 1000, name: 'v1' }],
        load: async () => '{',
        save: async () => { throw new Error('full'); },
        rename: async () => {},
      });
      tpw.ed.ui.versions.open();
    })()""")
    says = "document.querySelector('.tpw-versions > .tpw-versions-failed').textContent"
    ed.page.wait_for_function(f'{ITEMS}.length === 2')
    ed.page.locator('.tpw-versions-item', has_text='v1').click()
    ed.page.wait_for_function(f"{says}.includes('damaged')")
    ed.js("tpw.ed.ui.versions.keeper.keep().catch(() => {})")
    ed.page.wait_for_function("tpw.ed.ui.versions.keeper.failed === 'save'")
    eq('damaged' in ed.js(says), True)
    ed.js("tpw.ed.ui.versions.close(); tpw.ed.ui.versions.open()")
    eq('could not be saved' in ed.js(says), True)


@test
def what_belongs_to_the_text_attends_to_the_version(ed):
    written(ed, 'First needle', 'Second')
    ed.js("tpw.comments.store.addThread({ id: 'c1', author: { id: 'x', name: 'Bob' }, text: 'Why?' })")
    r = ed.leaf('This page')
    ed.js("([a, b]) => { tpw.view.command((ctx) => { ctx.editor.setMarkAttr(a, b, 'comment', 'c1', 1, 1); return { anchor: a }; }); }", [r['start'], r['start'] + 4])
    ed.js("tpw.ed.ui.versions.save('With a comment')")
    ed.js("tpw.comments.remove('c1')")
    ed.press('Mod+Shift+Alt+h')
    choose(ed, 'With a comment')
    card = ed.page.locator('.tpw-version .tpw-comment-card')
    eq(card.locator('.tpw-cc-body').inner_text(), 'Why?')
    eq(ed.js(VISIBLE, '.tpw-version .tpw-comment-card :is(button, textarea)'), 0, 'there to be read')
    choose(ed, 'First needle')
    eq(card.count(), 0)
    ed.press('Mod+f')
    ed.type('needle')
    ed.page.wait_for_function("document.querySelector('.tpw-find-count').textContent === '1 of 1'")
    eq(ed.js('tpwExport.toMarkdown().split("\\n")[0]'), '# First needle')
    ed.press('Escape')
    ed.page.click('.tpw-version-back')
    eq(ed.js('tpwExport.toMarkdown().split("\\n")[0]'), '# Second now')
    eq(ed.js('tpw.find.view === tpw.view'), True)


def compare(ed, how, ui='tpw.ed.ui.versions'):
    ed.page.locator('.tpw-version-changes select').select_option(how)
    ed.page.wait_for_function(f'!!{ui}.changes')


@test
def what_changed_since_the_version_before(ed):
    ed.open('versionPause=600000')
    ed.js("tpw.ed.ui.versions.save('First')")
    ed.caret('This page', 5)
    ed.type('new ')
    ed.js("tpw.ed.ui.versions.save('Second')")
    r = ed.leaf('This new')
    ed.select(r['start'], r['start'] + 4)
    ed.press('Mod+b')
    ed.js('''(() => { const v = tpw.view; const r = v.leaves.at(-1);
      v.command((ctx) => { ctx.editor.applyEdit(r.start + r.len, r.start + r.len, ' At the very end.', 2, ctx.now()); return { anchor: 0 }; }); })()''')
    ed.js("tpw.ed.ui.versions.save('Third')")
    before = ed.js('JSON.stringify(tpw.editor.toJSON())')
    ed.press('Mod+Shift+Alt+h')
    choose(ed, 'Third')
    compare(ed, 'before')
    said = "document.querySelector('.tpw-version-change').textContent"
    buttons = ed.page.locator('.tpw-version-steps button')
    buttons.nth(1).click()
    eq(ed.js(said), 'Format: bold')
    buttons.nth(1).click()
    assert ed.js(said).endswith(': added \u201cAt the very end.\u201d'), ed.js(said)
    eq(ed.js("document.querySelector('.tpw-versions-status').textContent"), f'2 of 2. {ed.js(said)}')
    seen = "(() => { const r = document.querySelector('.tpw-version .tpw-diff-now').getBoundingClientRect(); return r.top > document.querySelector('.tpw-version-bar').getBoundingClientRect().bottom && r.bottom < innerHeight; })()"
    eq(ed.js(seen), True)
    buttons.nth(1).click()
    eq(ed.js(said), 'Format: bold', 'and round')
    # The next one that is looked at is compared as well, and the oldest has
    # nothing to be compared with.
    choose(ed, 'Second')
    ed.page.wait_for_function("tpw.ed.ui.versions.changes?.length === 1")
    ed.page.locator('.tpw-version [data-x-tpw-diff^=ins]').first.click()
    eq(ed.js(said), 'Alice: added \u201cnew\u201d')
    choose(ed, 'First')
    ed.page.wait_for_function(f"{said} === 'There is no version before this one'")
    eq(ed.js("document.querySelectorAll('.tpw-version [data-x-tpw-diff]').length"), 0)
    compare(ed, 'now')
    eq(ed.js('tpw.ed.ui.versions.changes.length'), 3)
    # A file gets the version, not what is marked in it.
    assert ed.js('tpwExport.toMarkdown()').split('\n')[2].startswith('This page'), ed.js('tpwExport.toMarkdown()')
    eq(ed.js('[tpw.ed.ui.versions.changes, tpw.ed.ui.versions.shown !== null]'), [None, True])
    ed.page.click('.tpw-version-back')
    eq(ed.js('JSON.stringify(tpw.editor.toJSON())') == before, True)


@test
def the_marks_stay_out_of_the_document(ed):
    written(ed, 'First', 'Second')
    ed.press('Mod+Shift+Alt+h')
    choose(ed, 'Second')
    compare(ed, 'before')
    html = ed.js('''(() => {
      const v = tpw.ed.ui.versions.shown;
      const dt = new DataTransfer();
      v._fillTransfer(dt, 0, v.leaves.at(-1).start);
      return dt.getData('text/html');
    })()''')
    assert 'Second' in html and 'diff' not in html, html[:300]


@test
def a_comparison_that_cannot_be_made_is_told_of(ed):
    open_page(ed)
    mount(ed, """doc: '<p>one</p>', versions: { times: { first: 1e6 }, store: {
      list: () => [3, 2, 1].map((id) => ({ id, time: id * 1000, name: 'v' + id })),
      load(id) { if (id === 1) throw new Error('gone'); return { v: 1, threads: [], doc: { v: 1, blocks: id === 2 ? [{ depth: 'x', runs: 7 }] : [{ kind: 0, depth: 0, attrs: {}, runs: [] }] } }; },
      save: () => 1, rename() {},
    } }""")
    ed.js("void tpw.ui.versions.open()")
    ed.page.locator('.tpw-versions-item', has_text='v3').click()
    ed.page.wait_for_function('!!tpw.ui.versions.shown')
    ed.page.locator('.tpw-version-changes select').select_option('before')
    ed.page.wait_for_function("document.querySelector('.tpw-version-change').textContent === 'The two could not be compared'")
    eq(ed.js('tpw.ui.versions.shown.leaves.length'), 1)
    ed.page.locator('.tpw-version-changes select').select_option('none')
    eq(ed.js("document.querySelector('.tpw-version-change').textContent"), '')


@test
def going_back(ed):
    written(ed, 'First', 'Second')
    r = ed.leaf('This page')
    ed.select(r['start'], r['start'] + 4)
    ed.press('Mod+b')
    now = ed.texts()
    ed.press('Mod+Shift+Alt+h')
    choose(ed, 'First')
    ed.page.click('.tpw-version-restore')
    ed.page.wait_for_function("tpw.view.leaves[0].text === 'First'")
    eq([ed.js(SHOWN), ed.js('document.activeElement === tpw.view.root')], [None, True])
    eq(ed.js("document.querySelector('.tpw-versions-status').textContent"), 'The document is this version again. Undo takes that back.')
    ed.page.wait_for_function("tpw.ed.ui.versions.keeper.list[0].kind === 'restore'")
    eq(ed.js("document.querySelectorAll('.tpw-dom p strong').length"), 1, 'the format went as well')
    ed.press('Mod+z')
    eq(ed.texts(), now)
    # What it was is there to be looked at, and it is the document again.
    ed.page.locator('.tpw-versions-item', has_text='before going back').click()
    ed.page.wait_for_function("tpw.ed.ui.versions.shown?.leaves[0].text === 'Second now'")
    ed.page.click('.tpw-version-restore')
    ed.page.wait_for_function("document.querySelector('.tpw-version-change').textContent === 'The document is the same as this version'")


@test
def no_going_back_while_suggesting(ed):
    written(ed, 'First', 'Second')
    ed.js("tpw.view.setMode('suggest'); tpw.ed.ui.versions.open()")
    choose(ed, 'First')
    ed.page.click('.tpw-version-restore')
    ed.page.wait_for_function("document.querySelector('.tpw-version-change').textContent.includes('cannot be suggested')")
    ed.page.click('.tpw-version-back')
    eq([ed.js('tpw.view.mode'), ed.texts()[0]], ['suggest', 'Second now'])


@test
def going_back_while_a_peer_types(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0&versionPause=600000')
    ui = "tpwc.clients.get('alice').versions"
    p.evaluate(f"{ui}.save('Start')")
    start = texts(p, 'alice')
    place(p, 'alice', 'Each ', 4)
    p.keyboard.type(' and every')
    place(p, 'bob', 'Move the', 0)
    p.keyboard.type('Bob: ')
    wait_converged(p)
    p.evaluate(f"{ui}.open()")
    p.locator('[data-client=alice] .tpw-versions-item', has_text='Start').click()
    p.wait_for_function(f'{ui}.shown')
    # Bob is in the middle of a line that goes back to what it was, and in the
    # version that is kept there is all he had written by then.
    place(p, 'bob', 'Bob: ', 5)
    p.evaluate(f"window.back = {ui}.restore()")
    p.keyboard.type('typed on')
    p.evaluate('back')
    wait_converged(p)
    after = texts(p, 'alice')
    eq(after, texts(p, 'bob'))
    assert any('Move the' in line for line in after) and not any('and every' in line for line in after), after
    kept = p.evaluate(f"{ui}.keeper.store._all.find((v) => v.kind === 'restore').content")
    written = ''.join(after) + kept
    assert 'Bob: ' in kept and all(part in written for part in ('typed', 'on')), written
    p.keyboard.type('!')
    wait_converged(p)
    assert start != texts(p, 'bob')


# The mock has no rule for it (see its noteOnce).
@test(backends=['wasm'])
def two_who_go_back_at_the_same_moment_have_it_once(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0&clients=3&versionPause=600000')
    ui = "tpwc.clients.get('{}').versions".format
    p.evaluate(f"{ui('alice')}.save('Start')")
    start = texts(p, 'alice')
    place(p, 'alice', 'Each ', 4)
    p.keyboard.type(' and every')
    place(p, 'alice', 'Move the', 4)
    p.keyboard.press('Enter')
    p.keyboard.type('A new line. ')
    wait_converged(p)
    for who in ('alice', 'bob'):
        p.evaluate(f"{ui(who)}.open()")
        p.locator(f'[data-client={who}] .tpw-versions-item', has_text='Start').click()
        p.wait_for_function(f"{ui(who)}.shown")
    # Each has gone back before hearing of the other, alice's is the first to
    # reach the server, and carol types then.
    for who, ms in (('alice', 400), ('bob', 800), ('carol', 400)):
        p.evaluate('([who, ms]) => tpwc.setLatency(who, ms)', [who, ms])
    eq(p.evaluate(f"Promise.all([{ui('alice')}.restore(), {ui('bob')}.restore()])"), [True, True])
    eq([texts(p, who) for who in ('alice', 'bob')], [start, start])
    # Going back took the focus to who did it last.
    place(p, 'carol', 'Collaborating', 0)
    p.keyboard.type('Carol: ')
    place(p, 'bob', 'Each ', 0)
    p.keyboard.type('Bob, after it: ')
    wait_converged(p)
    after = texts(p, 'alice')
    eq([line.replace('Carol: ', '').replace('Bob, after it: ', '') for line in after], start, 'the version is there once')
    assert sum('Carol: ' in line for line in after) == 1 and sum('Bob, after it: ' in line for line in after) == 1, after
    # The second is told whose it is, as undo there does not take it back.
    said = "(who) => document.querySelector(`[data-client=${who}] .tpw-versions-status`).textContent"
    eq(p.evaluate(said, 'alice'), 'The document is this version again. Undo takes that back.')
    eq(p.evaluate(said, 'bob'), 'Alice went back to this version at the same moment. It is theirs to undo.')
    # It is one step, of the one whose it became. The other has the typing to undo.
    place(p, 'bob', 'Each ', 0)
    while p.evaluate("tpwc.clients.get('bob').view.editor.canUndo()"):
        p.keyboard.press(f'{MOD}+z')
    wait_converged(p)
    eq([line.replace('Carol: ', '') for line in texts(p, 'alice')], start)
    place(p, 'alice', 'Each ', 0)
    p.keyboard.press(f'{MOD}+z')
    wait_converged(p)
    assert any('and every' in line for line in texts(p, 'bob')) and any('A new line. ' in line for line in texts(p, 'bob')), texts(p, 'bob')


@test
def a_file_keeps_what_it_replaces(ed):
    ed.open('versionPause=600000')
    wait_versions(ed, 1)
    ed.caret('This page', 0)
    ed.type('Mine. ')
    ed.page.set_input_files('#file-input', {'name': 'a.txt', 'mimeType': 'text/plain', 'buffer': b'Another text'})
    ed.page.wait_for_function("tpw.view.leaves[0].text === 'Another text'")
    ed.page.wait_for_function("tpw.ed.ui.versions.keeper.list?.[0].kind === 'file'")
    ed.press('Mod+Shift+Alt+h')
    ed.page.locator('.tpw-versions-item').nth(1).click()
    ed.page.wait_for_function('tpw.ed.ui.versions.shown')
    assert ed.js(SHOWN)[1].startswith('Mine. This page')


@test
def nothing_of_it_without_a_store(ed):
    open_page(ed)
    mount(ed, "doc: '<p>one</p>'")
    eq(ed.js("[tpw.ui.versions, tpw.ui.box.querySelectorAll('.tpw-stage, .tpw-versions, .tpw-version').length]"), [None, 0])
    menu(ed)
    eq(ed.js("document.querySelectorAll('[data-choice=versions]').length"), 0)


@test
def a_locked_document_has_a_history_to_read(ed):
    open_page(ed)
    mount(ed, """doc: '<p>one</p>', readOnly: true, versions: { times: { first: 10, pause: 10, breath: 5 }, store: {
      saved: 0,
      list: () => [{ id: 7, time: 1000, name: 'Old' }],
      load: () => JSON.stringify({ v: 1, doc: { v: 1, blocks: [{ kind: 0, depth: 0, attrs: {}, runs: [{ text: 'was', marks: 0, attrs: {}, author: 1 }] }] }, threads: [] }),
      save() { window.saves = (window.saves ?? 0) + 1; return 1; }, rename() {},
    } }""")
    menu(ed)
    ed.page.click('[data-choice=versions]')
    ed.page.locator('.tpw-versions-item', has_text='Old').click()
    ed.page.wait_for_function('tpw.ui.versions.shown')
    eq(ed.js(VISIBLE, '.tpw-version-name, .tpw-version-restore, .tpw-versions-save'), 0)
    eq(ed.js('tpw.ui.versions.restore()'), False)
    # What the host sets while the old one shows holds afterwards.
    ed.js('tpw.setReadOnly(false)')
    eq(ed.js('tpw.view.readOnly'), True)
    ed.page.click('.tpw-version-back')
    eq(ed.js('[tpw.view.readOnly, tpw.view.mode]'), [False, 'edit'])
    eq(ed.js('window.saves ?? 0'), 0)


@test
def two_editors_and_one_that_goes_while_its_store_works(ed):
    open_page(ed)
    slow = "versions: { times: { first: 1e6 }, store: { list: async () => { await new Promise((r) => { window.go = r; }); return [{ id: 1, time: 5 }]; }, load: () => new Promise((r) => { window.give = r; }), save: async () => 1, rename() {} } }"
    mount(ed, f"doc: '<p>one</p>', {slow}")
    mount(ed, "doc: '<p>two</p>', versions: true", name='tpw2', parent='second')
    ed.js("void tpw2.ui.versions.save('Two')")
    wait_versions(ed, 1, 'tpw2.ui')
    ed.js('tpw2.ui.versions.open()')
    eq(ed.js("[document.querySelectorAll('#host .tpw-versions-item').length, document.querySelectorAll('#second .tpw-versions-item').length]"), [0, 2])
    ed.page.locator('#second .tpw-versions-item', has_text='Two').click()
    ed.page.wait_for_function('tpw2.ui.versions.shown')
    eq(ed.js('[tpw.view.readOnly, tpw2.view.readOnly]'), [False, True])
    ed.js('tpw.ui.versions.open(); go()')
    ed.page.wait_for_function("document.querySelectorAll('#host .tpw-versions-item').length === 2")
    ed.js('void (window.showing = tpw.ui.versions.show(1))')
    ed.page.wait_for_function('!!window.give')
    ed.js("""tpw.destroy(); give('{"v":1,"doc":{"v":1,"blocks":[{"kind":0,"depth":0,"attrs":{},"runs":[]}]},"threads":[]}')""")
    eq(ed.js('showing'), False)
    ed.js('tpw2.destroy()')
    eq(ed.js("[document.getElementById('host').children.length, document.getElementById('second').children.length]"), [0, 0])


@test
def in_a_page_that_scrolls_the_bar_and_the_panel_stay(ed):
    open_page(ed)
    ed.page.set_viewport_size({'width': 1100, 'height': 500})
    mount(ed, "doc: Array.from({ length: 120 }, (_, i) => 'line ' + i).join('\\n'), versions: true", parent='second')
    ed.js("void tpw.ui.versions.save('Old')")
    wait_versions(ed, 1, 'tpw.ui')
    ed.js("tpw.view.focus(); tpw.view.setCaret(tpw.view.leaves[110].start); tpw.view.leaves[110].el.scrollIntoView()")
    ed.type('x')
    at = ed.js('scrollY')
    ed.press('Mod+Shift+Alt+h')
    ed.page.locator('.tpw-versions-item', has_text='Old').click()
    ed.page.wait_for_function('tpw.ui.versions.shown')
    ed.js("scrollBy(0, 1500)")
    seen = "(s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.top >= 0 && r.top < 100 && r.height > 20; }"
    eq([ed.js(seen, '.tpw-version-bar'), ed.js(seen, '.tpw-versions')], [True, True])
    ed.page.click('.tpw-version-back')
    eq(abs(ed.js('scrollY') - at) < 5, True, 'back where the writer was')


@test(touch=(375, 700))
def on_a_phone(ed):
    written(ed, 'First', 'Second')
    ed.js('tpw.ed.ui.versions.open()')
    eq(ed.js('document.scrollingElement.scrollWidth - innerWidth'), 0)
    choose(ed, 'First')
    # The panel makes room, and the bar leads back to both.
    ed.page.wait_for_function("document.querySelector('.tpw-versions').hidden")
    eq(ed.js("document.querySelector('.tpw-version-bar').scrollWidth <= innerWidth"), True)
    ed.page.click('.tpw-version-list')
    eq(ed.page.locator('.tpw-versions').is_visible(), True)
    ed.page.locator('.tpw-versions-item', has_text='The document now').click()
    eq([ed.js(SHOWN), ed.page.locator('.tpw-versions').is_visible()], [None, False])


@test
def over_the_text_of_a_narrow_window_there_is_one_thing_at_a_time(ed):
    shown = "['.tpw-outline', '.tpw-versions', '.tpw-find'].map((s) => { const e = document.querySelector(s); return Boolean(e) && !e.hidden && e.getClientRects().length > 0; })"
    opens = ['tpw.ed.ui.outline.open({ focus: true })', 'tpw.ed.ui.versions.open({ focus: true })', 'tpw.find.open()']
    for width, alone, earlier in ((390, True, False), (1400, False, False), (390, True, True), (1400, False, True)):
        ed.page.set_viewport_size({'width': width, 'height': 800})
        ed.open('versionPause=600000')
        if earlier:
            ed.js("tpw.ed.ui.versions.save('One').then((id) => tpw.ed.ui.versions.show(id)).then(() => tpw.ed.ui.versions.close())")
            ed.page.wait_for_selector('.tpw-version .tpw-dom')
        for first in range(3):
            for second in range(3):
                if first == second:
                    continue
                ed.js(opens[first])
                ed.js(opens[second])
                want = [i == second or (not alone and i == first) for i in range(3)]
                eq(ed.js(shown), want, f'{width}{" earlier" if earlier else ""}: {opens[first]} and then {opens[second]}')
                # The keyboard is in what opened last.
                eq(ed.js("(s) => Boolean(document.activeElement?.closest(s))", ['.tpw-outline', '.tpw-versions', '.tpw-find'][second]), True)
                ed.js('tpw.ed.ui.outline.close(); tpw.ed.ui.versions.close(); tpw.find.close()')


@test
def in_a_window_of_half_width_nothing_lies_on_the_find_bar(ed):
    names = ['.tpw-outline', '.tpw-versions', '.tpw-find']
    boxes = "(names) => names.map((s) => { const e = document.querySelector(s); if (!e || e.hidden || !e.getClientRects().length) return null; const r = e.getBoundingClientRect(); return [r.left, r.right, r.top, r.bottom]; })"
    opens = ['tpw.ed.ui.outline.open({ focus: true })', 'tpw.ed.ui.versions.open({ focus: true })', 'tpw.find.open()']
    # The bar is less wide than the text, which the outline lies over at both
    # widths and the versions at the second.
    for width, both in ((720, [(1, 2), (2, 1)]), (600, [])):
        for rtl in (False, True):
            ed.page.set_viewport_size({'width': width, 'height': 800})
            ed.open('versionPause=600000')
            if rtl:
                ed.js("document.documentElement.dir = 'rtl'")
            for first, second in ((0, 2), (2, 0), (1, 2), (2, 1)):
                said = f'{width}{" rtl" if rtl else ""}: {opens[first]} and then {opens[second]}'
                ed.js(opens[first])
                wait_frames(ed)
                ed.js(opens[second])
                wait_frames(ed)
                at = ed.js(boxes, names)
                eq([bool(at[first]), bool(at[second])], [(first, second) in both, True], said)
                if at[first]:
                    (a, b) = (at[first], at[second])
                    assert min(a[1], b[1]) <= max(a[0], b[0]) or min(a[3], b[3]) <= max(a[2], b[2]), (said, a, b)
                eq(ed.js("(s) => Boolean(document.activeElement?.closest(s))", names[second]), True, said)
                ed.js('tpw.ed.ui.outline.close(); tpw.ed.ui.versions.close(); tpw.find.close()')


@test
def peers_write_on_underneath(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0&versionPause=600000')
    ui = "tpwc.clients.get('alice').versions"
    p.evaluate(f"{ui}.save('Start')")
    place(p, 'alice', 'Each ', 4)
    p.evaluate(f"{ui}.open()")
    p.locator('[data-client=alice] .tpw-versions-item', has_text='Start').click()
    p.wait_for_function(f'{ui}.shown')
    place(p, 'bob', 'Move the', 0)
    p.keyboard.type('Bob was here. ')
    p.keyboard.press('Enter')
    wait_converged(p)
    assert 'Bob was here' not in p.evaluate(f"{ui}.shown.root.textContent")
    eq(p.evaluate("[...document.querySelectorAll('[data-client=alice] .tpw-version :is(.tpw-remote-caret, .tpw-remote-flag)')].length"), 0)
    eq(p.evaluate(VISIBLE, '[data-client=alice] :is(.tpw-remote-caret, .tpw-remote-flag)'), 0)
    p.locator('[data-client=alice] .tpw-version-back').click()
    eq(texts(p, 'alice'), texts(p, 'bob'))
    p.keyboard.type('Alice, ')
    wait_converged(p)
    assert leaf(p, 'bob', 'Alice, ')['text'].startswith('EachAlice, '), leaf(p, 'bob', 'Alice, ')


@test
def people_in_one_document_keep_one_version_of_it(ed):
    p = open_collab(ed.page, ed.backend, 'latency=0&clients=3&versionPause=1000')
    count = "tpwc.clients.get('bob').versions.keeper.store._all.length"
    p.wait_for_timeout(1000)
    for word in ('One. ', 'Two. '):
        had = p.evaluate(count)
        place(p, 'alice', 'Each ', 0)
        p.keyboard.type(f'A {word}')
        place(p, 'carol', 'Move the', 0)
        p.keyboard.type(f'C {word}')
        wait_converged(p)
        p.wait_for_function(f'(had) => {count} > had', arg=had)
        p.wait_for_timeout(3000)
        eq(p.evaluate(count), had + 1)
    people = p.evaluate("tpwc.clients.get('bob').versions.keeper.store._all.at(-1).people.map((x) => x.name).sort()")
    eq(people, ['Alice', 'Carol'])


if __name__ == '__main__':
    run()
