// What a peer, a file or a pasted page may send that no program of ours
// would: each test is a harmless sample of one of them.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CommentStore } from '../src/dom/comments-core.js';
import { irToDocx } from '../src/export/docx.js';
import { markdownToHtml } from '../src/export/md-import.js';
import { needsTrial, compileQuery, SEP_SOURCE } from '../src/dom/find-core.js';
import { Trial } from '../src/dom/find-trial.js';
import { fetchImages } from '../src/export/fetch-images.js';

const P = 0;

describe('comments from a peer', () => {
  // A relay passes comment ops on unread, so the time in one is whatever its
  // sender wrote. A Date holds 8.64e15 ms either way and no more.
  for (const time of [1e300, -1e300, 8.64e15 + 1, '1e99', -8.64e15 - 1]) {
    test(`a time no clock shows (${time}) does not stop the document from being saved`, () => {
      const store = new CommentStore();
      store.apply({ op: 'add', thread: { id: 't1', author: { id: '7', name: 'Ada' }, text: 'first', time } });
      store.apply({ op: 'reply', id: 't1', reply: { id: 'r1', author: { id: '8', name: 'Bo' }, text: 'second', time } });
      const thread = store.get('t1');
      assert.equal(thread.replies.length, 1);
      for (const t of [thread.time, thread.replies[0].time]) {
        assert.ok(!Number.isNaN(new Date(t).getTime()), `${t} is no time`);
      }
      const ir = [{ kind: P, inlines: [{ text: 'noted', marks: 0, attrs: { comment: 't1' } }] }];
      const file = irToDocx(ir, { comments: (id) => store.get(id) });
      assert.ok(file.length > 0);
    });
  }

  test('a time a clock shows stays as it is', () => {
    const store = new CommentStore();
    for (const [id, time] of [['a', 0], ['b', 1765000000000], ['c', -1], ['d', 8.64e15]]) {
      store.apply({ op: 'add', thread: { id, author: { name: 'Ada' }, text: 'x', time } });
      assert.equal(store.get(id).time, time);
    }
  });
});

describe('the colour a peer names', () => {
  // The least of a page the caret overlay of the canvas view needs.
  function page() {
    const made = [];
    const element = () => {
      const el = { style: {}, dataset: {}, children: [], classList: { toggle() {} }, hidden: false };
      el.append = (...kids) => el.children.push(...kids);
      el.querySelector = () => null;
      el.remove = () => {};
      Object.defineProperty(el, 'firstChild', { get: () => el.children[0] });
      made.push(el);
      return el;
    };
    return { made, document: { createElement: element }, CSS: { escape: (s) => s }, requestAnimationFrame: (fn) => (fn(), 1), cancelAnimationFrame() {} };
  }

  test('is a colour or it is not used: the name of a picture would have every peer fetch it', async () => {
    const fake = page();
    const before = {};
    for (const key of Object.keys(fake)) {
      if (key === 'made') continue;
      before[key] = globalThis[key];
      globalThis[key] = fake[key];
    }
    try {
      const { attachRemoteCarets } = await import('../src/remote-carets.js');
      const fills = [];
      const view = {
        scrollEl: fake.document.createElement(),
        editor: { len: () => 10 },
        use() {},
        registerDecorationStyle: (cls, style) => fills.push(style.fill),
        _xyFromPos: () => ({ x: 0, y: 20, lineHeight: 18 }),
        _schedulePaint() {},
      };
      const peers = [
        { client: 'a', author: 1, name: 'A', color: 'url(//elsewhere.example/x)', anchor: 1, head: 1 },
        { client: 'b', author: 2, name: 'B', color: 'hsl(210, 70%, 45%)', anchor: 2, head: 2 },
        { client: 'c', author: 3, name: 'C', color: '#1a73e8', anchor: 3, head: 3 },
      ];
      attachRemoteCarets(view, () => peers).update();
      const used = [...fills, ...fake.made.flatMap((el) => (el.style.background ? [el.style.background] : []))];
      assert.ok(used.length >= 9, `${used.length} colours set`);
      for (const colour of used) assert.ok(!/url|elsewhere/.test(colour), colour);
      assert.ok(used.includes('hsl(210, 70%, 45%)') && used.includes('#1a73e8'));
    } finally {
      for (const key of Object.keys(before)) {
        if (before[key] === undefined) delete globalThis[key];
        else globalThis[key] = before[key];
      }
    }
  });
});

describe('a Markdown file made to be slow', () => {
  // Each is about 300 KB of one thing over and over, that a reader which
  // tries every opener on its own reads for a minute or more (80 KB of "[a]("
  // took 3 s). Read in one pass they take milliseconds, so the limit leaves
  // room for a busy computer.
  const LIMIT_MS = 4000;
  const cases = {
    'links that never close': '[a]('.repeat(75000),
    'images that never close': '![a]('.repeat(60000),
    'addresses in angle brackets that never close': '[a](<'.repeat(60000),
    'brackets alone': '['.repeat(300000),
    'links whose addresses run into the next': `${'[a](x'.repeat(60000)} y)`,
    'a long gap inside a line': `a${' '.repeat(300000)}b\nc`,
    'a long run of tabs': `a${'\t'.repeat(75000)}b`,
    'strike marks that never close': '~~a '.repeat(75000),
    'a heading with a long gap': `# a${' '.repeat(300000)}b`,
    'a fence with a long name and a backtick': `\`\`\`${'a'.repeat(300000)}\``,
    'a fence with a long gap and a backtick': `\`\`\`${' '.repeat(300000)}\``,
    'image tags that never close': '<img '.repeat(60000),
    'a list with a blank line after every item': '- a\n\n'.repeat(50000),
  };
  for (const [name, md] of Object.entries(cases)) {
    test(name, () => {
      const t0 = performance.now();
      const html = markdownToHtml(md);
      const ms = performance.now() - t0;
      assert.ok(html.length > 0);
      assert.ok(ms < LIMIT_MS, `${Math.round(ms)} ms for ${md.length} characters`);
    });
  }

  test('quotes inside quotes without end are read, the deepest as text', () => {
    const html = markdownToHtml(`${'>'.repeat(100000)} deep`);
    assert.equal(html.match(/<blockquote>/g).length, 32);
    assert.ok(html.includes('deep'));
    assert.equal(markdownToHtml('> > quoted'), '<blockquote><blockquote><p>quoted</p></blockquote></blockquote>');
  });

  test('what these read is what it was', () => {
    const same = [
      ['a [b](http://x.y/z "t") c', 'a <a href="http://x.y/z">b</a> c'],
      ['[a [b](u)', '<a href="u">a [b</a>'],
      ['[](x[b](y)', '[](x<a href="y">b</a>'],
      ['![a](p.png) and ![b](', '<img src="p.png" alt="a"> and ![b]('],
      ['x <img src="p.png"> y <img z', 'x <img src="p.png"> y &lt;img z'],
      ['[a](x y) [b](z)', '[a](x y) <a href="z">b</a>'],
      ['~~a~~ ~~ b~~ ~~c~~', '<s>a</s> ~~ b~~ <s>c</s>'],
      ['one  \ntwo', 'one<br>two'],
    ];
    for (const [md, html] of same) assert.equal(markdownToHtml(md), `<p>${html}</p>`, md);
    assert.equal(markdownToHtml('## Title ##  '), '<h2>Title</h2>');
    assert.equal(markdownToHtml('# a # #'), '<h1>a #</h1>');
    assert.equal(markdownToHtml('# ##'), '<h1>##</h1>');
    assert.equal(markdownToHtml('#no'), '<p>#no</p>');
    assert.equal(markdownToHtml('```js extra\nx\n```'), '<pre data-lang="js"><code class="language-js">x</code></pre>');
    assert.equal(markdownToHtml('``` a`b'), '<p>``` a`b</p>');
  });
});

describe('a pattern typed into the find bar', () => {
  const text = 'one two three\nfour five';

  test('is tried out first when its worst case is more than a moment', () => {
    const tried = (query, raw = text) => needsTrial(compileQuery(query, { regex: true }).re.source, raw);
    const plain = [
      'cat', 'c[aeiou]ts$', 'two\\s*three', '\\w+$', 'a[*+{|?]b', '\\p{L}+', 'x\\{', '[\\]*+]x', 'colou?r|gr[ae]y', '(?:ab)+', '\\w+?x', 'a\\?b+',
      'two.three', '(\\w+)@(\\w+)', '\\d{4}-\\d{2}', 'https?://\\S+', '(?<u>\\w+) at', '(a+)?b', '.*x.*',
    ];
    for (const query of plain) assert.equal(tried(query), false, query);
    // A repeat around a repeat or a choice, at any depth, and a look back at a group.
    for (const risky of ['(a+)+$', '(\\w+\\s?)+$', '(a|aa)+$', '(aa?)+$', '((a+)b?)*c', '(x(a|b))+', '(a)\\1+', '(?<n>a)\\k<n>', '(a*)*', '(a+){2}']) {
      assert.equal(tried(risky), true, risky);
    }
    // Choices alone double the work each, with nothing repeated.
    assert.equal(tried(`${'a?'.repeat(19)}b`), false);
    assert.equal(tried(`${'a?'.repeat(30)}${'a'.repeat(30)}`), true);
    // Repeats in a row are a matter of how long a paragraph is.
    assert.equal(tried('a+b', 'a'.repeat(14000)), false);
    assert.equal(tried('a+b', 'a'.repeat(15000)), true);
    assert.equal(tried('a*a*b', 'a'.repeat(580)), false);
    assert.equal(tried('a*a*b', 'a'.repeat(600)), true);
    assert.equal(tried('a*a*b', `${'a'.repeat(500)}\n${'a'.repeat(500)}`), false);
    assert.equal(tried('a*a*a*b', 'a'.repeat(150)), true);
    // What was not typed as a pattern is none.
    assert.equal(compileQuery('(a+)+$', { regex: false }).regex, false);
  });

  // A window with timers and a worker that answers when the test says so.
  function fakeWindow({ loads = true } = {}) {
    const win = { made: [], timers: new Map(), next: 1 };
    win.setTimeout = (fn, ms) => (win.timers.set(win.next, { fn, ms }), win.next++);
    win.clearTimeout = (id) => win.timers.delete(id);
    win.Worker = class {
      constructor(url) {
        this.url = String(url);
        this.sent = [];
        this.ended = false;
        win.made.push(this);
        if (!loads) throw new Error('refused by the policy of the page');
      }

      postMessage(m) {
        this.sent.push(m);
      }

      terminate() {
        this.ended = true;
      }
    };
    return win;
  }

  test('runs on the page once it got through the text in the worker', () => {
    const win = fakeWindow();
    const trial = new Trial(win, { budgetMs: 50 });
    const calls = [];
    const inner = { finished: false, cancel: () => calls.push('cancel inner') };
    const run = trial.run(text, /(\w+\s?)+$/gi, () => (calls.push('go'), inner), () => calls.push('slow'));
    assert.equal(run.finished, false);
    assert.deepEqual(calls, []);
    const [worker] = win.made;
    assert.ok(worker.url.endsWith('/find-worker.js'));
    assert.deepEqual({ ...worker.sent[0], id: 0 }, { id: 0, raw: text, source: '(\\w+\\s?)+$', flags: 'gi', sep: SEP_SOURCE, limit: 200000 });
    worker.onmessage({ data: { id: worker.sent[0].id } });
    assert.deepEqual(calls, ['go']);
    assert.equal(win.timers.size, 0);
    run.cancel();
    assert.deepEqual(calls, ['go', 'cancel inner']);
    // The worker that came through is kept for the next pattern.
    trial.run(text, /a*a*b/g, () => inner, () => {});
    assert.equal(win.made.length, 1);
    assert.equal(worker.ended, false);
    trial.dispose();
    assert.equal(worker.ended, true);
  });

  test('is given up, and its worker ended, when the time runs out', () => {
    const win = fakeWindow();
    const trial = new Trial(win, { budgetMs: 50 });
    const calls = [];
    trial.run(text, /(a+)+$/g, () => calls.push('go'), () => calls.push('slow'));
    const [timer] = win.timers.values();
    assert.equal(timer.ms, 50);
    timer.fn();
    assert.deepEqual(calls, ['slow']);
    assert.equal(win.made[0].ended, true);
    // An answer that comes after all is for nobody.
    win.made[0].onmessage({ data: { id: win.made[0].sent[0].id } });
    assert.deepEqual(calls, ['slow']);
    // The next pattern gets a worker of its own.
    trial.run(text, /a+a+/g, () => calls.push('go'), () => calls.push('slow'));
    assert.equal(win.made.length, 2);
    win.made[1].onmessage({ data: { id: win.made[1].sent[0].id } });
    assert.deepEqual(calls, ['slow', 'go']);
  });

  test('a new pattern ends the trial of the one before it', () => {
    const win = fakeWindow();
    const trial = new Trial(win);
    const calls = [];
    trial.run(text, /(a+)+$/g, () => calls.push('first'), () => calls.push('slow'));
    trial.run(text, /a+b+/g, () => calls.push('second'), () => calls.push('slow'));
    assert.equal(win.made[0].ended, true);
    assert.equal(win.timers.size, 1);
    win.made[1].onmessage({ data: { id: win.made[1].sent[0].id } });
    assert.deepEqual(calls, ['second']);
  });

  test('runs at once where there is no worker to try it in', () => {
    const inner = { finished: true, cancel() {} };
    assert.equal(new Trial({}).run(text, /(a+)+$/g, () => inner, () => {}), inner);
    assert.equal(new Trial(undefined).run(text, /(a+)+$/g, () => inner, () => {}), inner);
    const refused = fakeWindow({ loads: false });
    assert.equal(new Trial(refused).run(text, /(a+)+$/g, () => inner, () => {}), inner);
    // One whose script the page's policy keeps from loading says so later.
    const win = fakeWindow();
    const trial = new Trial(win);
    const calls = [];
    trial.run(text, /(a+)+$/g, () => calls.push('go'), () => calls.push('slow'));
    win.made[0].onerror({});
    assert.deepEqual(calls, ['go']);
    assert.equal(trial.run(text, /(a+)+$/g, () => inner, () => {}), inner);
    assert.equal(win.made.length, 1);
  });
});

describe('the pictures a Word file has to carry', () => {
  const image = (src) => ({ kind: P, inlines: [], image: { src, alt: 'a picture' } });

  // An address is text in the document: cut short in a paste, or typed by a
  // peer, it is no longer the picture it says it is.
  for (const data of ['A', '====', 'AAAA=AAA', 'iVBORw0KGgo']) {
    test(`one whose own data is damaged (${data}) is left out, and the rest is saved`, () => {
      const ir = [image(`data:image/png;base64,${data}`), { kind: P, inlines: [{ text: 'after', marks: 0 }] }];
      const file = irToDocx(ir);
      assert.ok(new TextDecoder('latin1').decode(file).includes('word/document.xml'));
    });
  }
  const bytes = (n) => new Uint8Array(n).fill(7);
  const body = (chunks, { hang = false } = {}) => new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(chunks.shift());
      else if (!hang) controller.close();
      // Else it says nothing more and never ends.
      else return new Promise(() => {});
      return undefined;
    },
  });
  // A network of five hosts, each with its own way of answering.
  const asked = [];
  const fetch = async (src, { signal }) => {
    asked.push(src);
    const { hostname } = new URL(src);
    if (hostname === 'good.example') return new Response(body([bytes(10), bytes(5)]));
    if (hostname === 'endless.example') return new Response(body(Array.from({ length: 50 }, () => bytes(1000))));
    if (hostname === 'stalls.example') return new Response(body([bytes(10)], { hang: true }));
    if (hostname === 'silent.example') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('ended'))));
    if (hostname === 'large.example') return new Response(body([bytes(1)]), { headers: { 'content-length': '999999999' } });
    return new Response('', { status: 404 });
  };

  test('come in their time and size or are left out, and the file is written either way', async () => {
    const srcs = ['good', 'endless', 'stalls', 'silent', 'large', 'gone'].map((host) => `https://${host}.example/p.png`);
    const table = { kind: P, inlines: [], table: { rows: [[{ blocks: [image(srcs[1])] }]] } };
    const blocks = [image(srcs[0]), table, ...srcs.slice(2).map(image), image('data:image/png;base64,AAAA')];
    const t0 = performance.now();
    const got = await fetchImages(blocks, { fetch, timeoutMs: 300, maxBytes: 20000 });
    const ms = performance.now() - t0;
    // Before there was a limit, the two that never end kept this from ever
    // coming back, and the one without end took memory until there was none.
    assert.ok(ms < 5000, `${Math.round(ms)} ms`);
    assert.deepEqual([...got.keys()], [srcs[0]]);
    assert.deepEqual(got.get(srcs[0]), bytes(15));
    assert.deepEqual(asked.slice().sort(), srcs.slice().sort());
  });
});
