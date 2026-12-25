// What a peer, a file or a pasted page may send that no program of ours
// would: each test is a harmless sample of one of them.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CommentStore } from '../src/dom/comments-core.js';
import { irToDocx } from '../src/export/docx.js';
import { markdownToHtml } from '../src/export/md-import.js';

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
