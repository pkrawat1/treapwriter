// node --test suite for web/src/clipboard.js — the rich-clipboard IR and its
// serialize/parse/apply functions (spec: docs/superpowers/specs/2026-07-17-
// clipboard.md). DOM-free: htmlToIR takes a parsed root node, so the browser's
// DOMParser is never needed here — fixtures are built either with the tiny
// el()/tx() fake-DOM helpers (plain {nodeType,tagName,childNodes,textContent}
// objects) or, for the full round-trip, with parseHtml() below, a minimal
// zero-dep parser of the well-formed subset irToHtml emits.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WgEditor } from '../src/mock-editor.js';
import { selectionToIR, irToHtml, irToText, htmlToIR, textToIR, applyIR } from '../src/clipboard.js';
import { blockContentStart } from '../src/block-pos.js';

// Block kinds / mark bits (frozen contract) — spelled out here so the tests
// read against named constants, not bare magic numbers.
const PARAGRAPH = 0;
const H1 = 1;
const H2 = 2;
const QUOTE = 7;
const CODE = 8; // block kind 8 (<pre>) AND mark bit 8 (<code>) — same number, different domain
const BULLET = 9;
const ORDERED = 10;
const BOLD = 1;
const ITALIC = 2;
const UNDERLINE = 4;

// --- fake DOM (spec: "plain objects with nodeType/tagName/childNodes/textContent") ---
const el = (tag, ...childNodes) => ({ nodeType: 1, tagName: tag, childNodes });
const tx = (text) => ({ nodeType: 3, textContent: text });

// Minimal HTML parser for the round-trip only — parses the well-formed,
// attribute-free, no-void-element subset irToHtml produces into the same
// fake-DOM node shape htmlToIR consumes. NOT a general HTML parser (the browser
// paste path uses the native DOMParser); it exists so the round-trip can assert
// against irToHtml's actual string output rather than a hand-built tree.
function parseHtml(html) {
  const root = { nodeType: 1, tagName: 'body', childNodes: [] };
  const stack = [root];
  const re = /<\/?([a-zA-Z0-9]+)\s*>|([^<]+)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[2] !== undefined) {
      stack[stack.length - 1].childNodes.push({ nodeType: 3, textContent: unescapeHtml(m[2]) });
    } else if (m[0][1] === '/') {
      stack.pop();
    } else {
      const node = { nodeType: 1, tagName: m[1].toLowerCase(), childNodes: [] };
      stack[stack.length - 1].childNodes.push(node);
      stack.push(node);
    }
  }
  return root;
}
// Reverse of clipboard.js's escapeHtml. &amp; must come LAST so an original
// literal "&lt;" (escaped to "&amp;lt;") doesn't get double-decoded.
function unescapeHtml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// [len, marks] runs of a line's VISIBLE text (drops author — the IR has no
// author axis — and clips off the trailing '\n': the mock's lines() spans
// cover [lineStart, nextLineStart) so a non-final line's span set ends in a
// 1-unit run for its newline, which isn't part of the line's content).
function markRuns(ed, lineIdx) {
  const line = ed.blocks(lineIdx, lineIdx + 1)[0];
  const runs = [];
  let pos = 0;
  for (const [len, , marks] of line.spans) {
    const from = pos;
    pos += len;
    const clipTo = Math.min(pos, line.text.length);
    if (clipTo > from) runs.push([clipTo - from, marks]);
  }
  return runs;
}

describe('irToHtml: per block kind', () => {
  const inl = [{ text: 'x', marks: 0 }];
  test('paragraph -> <p>', () => {
    assert.equal(irToHtml([{ kind: PARAGRAPH, inlines: inl }]), '<p>x</p>');
  });
  test('h1..h6 -> <h1>..<h6>', () => {
    for (let k = 1; k <= 6; k++) {
      assert.equal(irToHtml([{ kind: k, inlines: inl }]), `<h${k}>x</h${k}>`);
    }
  });
  test('quote -> <blockquote> holding one <p> per line', () => {
    assert.equal(irToHtml([{ kind: QUOTE, inlines: inl }]), '<blockquote><p>x</p></blockquote>');
  });
  test('code block -> <pre><code>', () => {
    assert.equal(irToHtml([{ kind: CODE, inlines: inl }]), '<pre><code>x</code></pre>');
  });
  test('a single bullet / ordered block still wraps in <ul>/<ol>', () => {
    assert.equal(irToHtml([{ kind: BULLET, inlines: inl }]), '<ul><li>x</li></ul>');
    assert.equal(irToHtml([{ kind: ORDERED, inlines: inl }]), '<ol><li>x</li></ol>');
  });
  test('unknown kind falls back to <p>', () => {
    assert.equal(irToHtml([{ kind: 99, inlines: inl }]), '<p>x</p>');
  });
  // Docs and Word drop an empty <p> on paste; the <br> keeps the line.
  test('empty inlines -> a <br> body', () => {
    assert.equal(irToHtml([{ kind: PARAGRAPH, inlines: [] }]), '<p><br></p>');
  });
});

describe('irToHtml: marks and escaping', () => {
  test('nested marks serialize in a fixed strong>em>u>code order', () => {
    assert.equal(
      irToHtml([{ kind: PARAGRAPH, inlines: [{ text: 'x', marks: BOLD | ITALIC | UNDERLINE | CODE }] }]),
      '<p><strong><em><u><code>x</code></u></em></strong></p>',
    );
  });
  test('a single bit maps to its one tag', () => {
    assert.equal(irToHtml([{ kind: PARAGRAPH, inlines: [{ text: 'b', marks: BOLD }] }]), '<p><strong>b</strong></p>');
    assert.equal(irToHtml([{ kind: PARAGRAPH, inlines: [{ text: 'i', marks: ITALIC }] }]), '<p><em>i</em></p>');
    assert.equal(irToHtml([{ kind: PARAGRAPH, inlines: [{ text: 'u', marks: UNDERLINE }] }]), '<p><u>u</u></p>');
    assert.equal(irToHtml([{ kind: PARAGRAPH, inlines: [{ text: 'c', marks: CODE }] }]), '<p><code>c</code></p>');
  });
  test('text with HTML metacharacters is escaped', () => {
    assert.equal(
      irToHtml([{ kind: PARAGRAPH, inlines: [{ text: 'a<b>&c', marks: 0 }] }]),
      '<p>a&lt;b&gt;&amp;c</p>',
    );
  });
});

describe('irToHtml: list coalescing', () => {
  test('consecutive same-kind list blocks merge into one <ul>/<ol>', () => {
    assert.equal(
      irToHtml([
        { kind: BULLET, inlines: [{ text: 'a', marks: 0 }] },
        { kind: BULLET, inlines: [{ text: 'b', marks: 0 }] },
        { kind: PARAGRAPH, inlines: [{ text: 'p', marks: 0 }] },
        { kind: ORDERED, inlines: [{ text: 'c', marks: 0 }] },
        { kind: ORDERED, inlines: [{ text: 'd', marks: 0 }] },
      ]),
      '<ul><li>a</li><li>b</li></ul><p>p</p><ol><li>c</li><li>d</li></ol>',
    );
  });
  test('a bullet run broken by an ordered block does not merge across kinds', () => {
    assert.equal(
      irToHtml([
        { kind: BULLET, inlines: [{ text: 'a', marks: 0 }] },
        { kind: ORDERED, inlines: [{ text: 'b', marks: 0 }] },
      ]),
      '<ul><li>a</li></ul><ol><li>b</li></ol>',
    );
  });
});

describe('irToText', () => {
  test('block texts join by newline; lists get plain-text prefixes with restarting numbers', () => {
    assert.equal(
      irToText([
        { kind: PARAGRAPH, inlines: [{ text: 'para', marks: 0 }] },
        { kind: H1, inlines: [{ text: 'h1', marks: 0 }] },
        { kind: BULLET, inlines: [{ text: 'b1', marks: 0 }] },
        { kind: BULLET, inlines: [{ text: 'b2', marks: 0 }] },
        { kind: ORDERED, inlines: [{ text: 'o1', marks: 0 }] },
        { kind: ORDERED, inlines: [{ text: 'o2', marks: 0 }] },
      ]),
      'para\nh1\n- b1\n- b2\n1. o1\n2. o2',
    );
  });
  test('marks do not affect plain text; inline runs concatenate', () => {
    assert.equal(
      irToText([{ kind: PARAGRAPH, inlines: [{ text: 'a', marks: BOLD }, { text: 'b', marks: ITALIC }] }]),
      'ab',
    );
  });
});

describe('htmlToIR: block-level fixtures', () => {
  test('heading maps to its Hn kind', () => {
    assert.deepEqual(htmlToIR(el('body', el('h2', tx('Title')))), [
      { kind: H2, inlines: [{ text: 'Title', marks: 0 }] },
    ]);
  });
  test('paragraph maps to kind 0', () => {
    assert.deepEqual(htmlToIR(el('body', el('p', tx('hello')))), [
      { kind: PARAGRAPH, inlines: [{ text: 'hello', marks: 0 }] },
    ]);
  });
  test('blockquote and <pre> map to quote / code-block', () => {
    assert.deepEqual(htmlToIR(el('body', el('blockquote', tx('q')), el('pre', tx('code')))), [
      { kind: QUOTE, inlines: [{ text: 'q', marks: 0 }] },
      { kind: CODE, inlines: [{ text: 'code', marks: 0 }] },
    ]);
  });
  test('<ul>/<ol> expand to one BULLET/ORDERED block per <li>', () => {
    assert.deepEqual(htmlToIR(el('body', el('ul', el('li', tx('one')), el('li', tx('two'))))), [
      { kind: BULLET, inlines: [{ text: 'one', marks: 0 }] },
      { kind: BULLET, inlines: [{ text: 'two', marks: 0 }] },
    ]);
    assert.deepEqual(htmlToIR(el('body', el('ol', el('li', tx('one')), el('li', tx('two'))))), [
      { kind: ORDERED, inlines: [{ text: 'one', marks: 0 }] },
      { kind: ORDERED, inlines: [{ text: 'two', marks: 0 }] },
    ]);
  });
  test('unknown block-level wrappers (<div>) fall back to paragraph and are transparent', () => {
    assert.deepEqual(htmlToIR(el('body', el('div', tx('loose')))), [
      { kind: PARAGRAPH, inlines: [{ text: 'loose', marks: 0 }] },
    ]);
  });
});

describe('htmlToIR: inline marks', () => {
  test('strong/em/u/code and nested strong>em collect the right bits', () => {
    const root = el(
      'body',
      el(
        'p',
        el('strong', tx('B')),
        tx(' '),
        el('em', tx('I')),
        tx(' '),
        el('u', tx('U')),
        tx(' '),
        el('code', tx('C')),
        tx(' '),
        el('strong', el('em', tx('BI'))),
      ),
    );
    assert.deepEqual(htmlToIR(root), [
      {
        kind: PARAGRAPH,
        inlines: [
          { text: 'B', marks: BOLD },
          { text: ' ', marks: 0 },
          { text: 'I', marks: ITALIC },
          { text: ' ', marks: 0 },
          { text: 'U', marks: UNDERLINE },
          { text: ' ', marks: 0 },
          { text: 'C', marks: CODE },
          { text: ' ', marks: 0 },
          { text: 'BI', marks: BOLD | ITALIC },
        ],
      },
    ]);
  });
  test('<b>/<i> aliases map to bold/italic', () => {
    assert.deepEqual(htmlToIR(el('body', el('p', el('b', tx('x')), el('i', tx('y'))))), [
      { kind: PARAGRAPH, inlines: [{ text: 'x', marks: BOLD }, { text: 'y', marks: ITALIC }] },
    ]);
  });
  test('a bare mark element with no wrapping block starts an implicit paragraph', () => {
    assert.deepEqual(htmlToIR(el('body', el('strong', tx('bare')))), [
      { kind: PARAGRAPH, inlines: [{ text: 'bare', marks: BOLD }] },
    ]);
  });
});

describe('htmlToIR: sanitization', () => {
  test('<script> content is dropped entirely (both as a block sibling and inline)', () => {
    const root = el(
      'body',
      el('p', tx('safe '), el('script', tx('evil()'))),
      el('script', tx("alert('xss')")),
      el('p', tx('after')),
    );
    const ir = htmlToIR(root);
    assert.deepEqual(ir, [
      // Trailing whitespace collapses away at the end of a block, as it
      // does when a browser lays the paragraph out.
      { kind: PARAGRAPH, inlines: [{ text: 'safe', marks: 0 }] },
      { kind: PARAGRAPH, inlines: [{ text: 'after', marks: 0 }] },
    ]);
    // Defensively assert no script text leaked into any inline anywhere.
    const allText = ir.flatMap((b) => b.inlines.map((i) => i.text)).join('');
    assert.ok(!/evil|alert|xss/.test(allText), 'no script source may reach the IR');
  });
  test('<style> and <head> subtrees are dropped', () => {
    const root = el(
      'body',
      el('head', el('title', tx('page'))),
      el('style', tx('p{color:red}')),
      el('p', tx('content')),
    );
    assert.deepEqual(htmlToIR(root), [{ kind: PARAGRAPH, inlines: [{ text: 'content', marks: 0 }] }]);
  });
  test('element attributes are never read (only structure/text)', () => {
    // Extra props (attributes, event handlers) on the fake nodes must be
    // ignored — htmlToIR only ever touches nodeType/tagName/childNodes/text.
    const evil = el('p', tx('ok'));
    evil.onclick = "steal()";
    evil.attributes = [{ name: 'href', value: 'javascript:steal()' }];
    assert.deepEqual(htmlToIR(el('body', evil)), [{ kind: PARAGRAPH, inlines: [{ text: 'ok', marks: 0 }] }]);
  });
  test('whitespace-only text between block tags carries no content', () => {
    const root = el('body', el('p', tx('a')), tx('\n  \n'), el('p', tx('b')));
    assert.deepEqual(htmlToIR(root), [
      { kind: PARAGRAPH, inlines: [{ text: 'a', marks: 0 }] },
      { kind: PARAGRAPH, inlines: [{ text: 'b', marks: 0 }] },
    ]);
  });
});

describe('textToIR', () => {
  test('each line becomes a paragraph with one mark-0 inline', () => {
    assert.deepEqual(textToIR('a\nb\n\nc'), [
      { kind: PARAGRAPH, inlines: [{ text: 'a', marks: 0 }] },
      { kind: PARAGRAPH, inlines: [{ text: 'b', marks: 0 }] },
      { kind: PARAGRAPH, inlines: [{ text: '', marks: 0 }] },
      { kind: PARAGRAPH, inlines: [{ text: 'c', marks: 0 }] },
    ]);
  });
  test('applying textToIR reproduces the newlines as separate paragraph lines', () => {
    const ed = new WgEditor();
    ed.load('', 0);
    applyIR(ed, 0, 0, textToIR('a\nb'), 1, 1);
    assert.equal(ed.text(0, ed.len()), 'a\nb');
    assert.equal(ed.blockCount(), 2);
    assert.deepEqual(ed.blocks(0, ed.blockCount()).map((b) => b.kind), [PARAGRAPH, PARAGRAPH]);
  });
});

describe('selectionToIR', () => {
  function seed() {
    const ed = new WgEditor();
    ed.load('Title\nplain bold text', 1);
    ed.setBlockKind(0, 0, H1, 1, 1); // line 0 is an H1
    ed.toggleMark(12, 16, BOLD, true, 1, 1); // "bold" on line 1
    return ed;
  }
  test('a whole-document selection captures each line kind and its clipped mark runs', () => {
    assert.deepEqual(selectionToIR(seed(), 0, 21), [
      { kind: H1, inlines: [{ text: 'Title', marks: 0 }] },
      {
        kind: PARAGRAPH,
        inlines: [
          { text: 'plain ', marks: 0 },
          { text: 'bold', marks: BOLD },
          { text: ' text', marks: 0 },
        ],
      },
    ]);
  });
  test('a partial selection clips to the selected columns', () => {
    assert.deepEqual(selectionToIR(seed(), 12, 16), [
      { kind: PARAGRAPH, inlines: [{ text: 'bold', marks: BOLD }] },
    ]);
  });
  test('an empty (collapsed) selection yields no blocks', () => {
    assert.deepEqual(selectionToIR(seed(), 5, 5), []);
  });

  // Regression: clipboard.js carried its own copy of the pre-fix
  // blockContentStart whose sentinel skip had no ownership guard, so an empty
  // block's start resolved into the NEXT non-empty block. Every empty block
  // in the selection then rescanned the whole run of blanks after it. The IR
  // assertions pass against the old copy too (its negative column clipped to
  // nothing), so the probe bound is what catches the regression: keep it.
  test('a selection starting at an empty block: exact IR, and no rescan of the blank run', () => {
    const blanks = 40;
    const ed = new WgEditor();
    ed.load(`ab\n${'\n'.repeat(blanks)}cd`, 1);
    let probes = 0;
    const counted = new Proxy(ed, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === 'textContent') return (...args) => (probes++, value.apply(target, args));
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const from = blockContentStart(ed, 1);
    const to = blockContentStart(ed, blanks + 1) + 1; // through the "c"
    const ir = selectionToIR(counted, from, to);
    const expected = [
      ...Array.from({ length: blanks }, () => ({ kind: PARAGRAPH, inlines: [] })),
      { kind: PARAGRAPH, inlines: [{ text: 'c', marks: 0 }] },
    ];
    assert.deepEqual(ir, expected);
    assert.ok(probes <= 3 * (blanks + 1), `${probes} textContent probes for ${blanks + 1} blocks`);
  });

  test('an empty block selected on its own yields one empty block, not a phantom inline', () => {
    const ed = new WgEditor();
    ed.load('ab\n\ncd', 1);
    const at = blockContentStart(ed, 1);
    assert.deepEqual(selectionToIR(ed, at, at + 1), [{ kind: PARAGRAPH, inlines: [] }]);
  });
});

describe('applyIR', () => {
  test('a multi-block paste sets each line to its block kind', () => {
    const ed = new WgEditor();
    ed.load('', 0);
    const end = applyIR(
      ed,
      0,
      0,
      [
        { kind: H1, inlines: [{ text: 'Title', marks: 0 }] },
        { kind: PARAGRAPH, inlines: [{ text: 'para', marks: 0 }] },
        { kind: BULLET, inlines: [{ text: 'item1', marks: 0 }] },
        { kind: BULLET, inlines: [{ text: 'item2', marks: 0 }] },
      ],
      1,
      1,
    );
    assert.equal(ed.text(0, ed.len()), 'Title\npara\nitem1\nitem2');
    assert.deepEqual(ed.blocks(0, ed.blockCount()).map((b) => b.kind), [H1, PARAGRAPH, BULLET, BULLET]);
    assert.equal(end, ed.len(), 'returns the caret position at the end of the inserted content');
  });
  test('marks land on exactly the right ranges', () => {
    const ed = new WgEditor();
    ed.load('', 0);
    applyIR(
      ed,
      0,
      0,
      [
        {
          kind: PARAGRAPH,
          inlines: [
            { text: 'a', marks: 0 },
            { text: 'BOLD', marks: BOLD },
            { text: 'b', marks: 0 },
            { text: 'IT', marks: ITALIC },
          ],
        },
      ],
      1,
      1,
    );
    assert.equal(ed.text(0, ed.len()), 'aBOLDbIT');
    assert.deepEqual(markRuns(ed, 0), [
      [1, 0],
      [4, BOLD],
      [1, 0],
      [2, ITALIC],
    ]);
  });
  test('pasting over a non-empty selection replaces it', () => {
    const ed = new WgEditor();
    ed.load('aaabbbccc', 1); // select "bbb" at [3, 6)
    const end = applyIR(ed, 3, 6, [{ kind: PARAGRAPH, inlines: [{ text: 'X', marks: 0 }] }], 2, 2);
    assert.equal(ed.text(0, ed.len()), 'aaaXccc');
    assert.equal(end, 4);
  });
  test('a multi-block paste over a selection splits the surrounding line', () => {
    const ed = new WgEditor();
    ed.load('aaabbbccc', 1);
    applyIR(
      ed,
      3,
      6,
      [
        { kind: H1, inlines: [{ text: 'ONE', marks: 0 }] },
        { kind: PARAGRAPH, inlines: [{ text: 'TWO', marks: 0 }] },
      ],
      2,
      2,
    );
    assert.equal(ed.text(0, ed.len()), 'aaaONE\nTWOccc');
    assert.equal(ed.blockKind(0), H1); // the head line (aaaONE) took the first block's kind
    assert.equal(ed.blockKind(1), PARAGRAPH);
  });
  test('degrades to text-only when the backend lacks setBlockKind/toggleMark', () => {
    const ed = new WgEditor();
    ed.load('', 0);
    const bareBackend = { applyEdit: (...args) => ed.applyEdit(...args) };
    applyIR(bareBackend, 0, 0, [{ kind: H1, inlines: [{ text: 'hi', marks: BOLD }] }], 1, 1);
    assert.equal(ed.text(0, ed.len()), 'hi', 'text is still inserted');
    assert.equal(ed.blockKind(0), PARAGRAPH, 'block kind was NOT applied (no setBlockKind)');
    assert.equal(ed.marksAt(1), 0, 'marks were NOT applied (no toggleMark)');
  });
  test('a single undo() fully reverses a multi-block/multi-mark paste (one transaction)', () => {
    // setBlockKind isn't tracked on the mock's undo stack at all (documented
    // mock limitation — see mock-editor.js's file header), so this checks
    // what grouping actually promises here: the applyEdit + toggleMark calls
    // applyIR issues collapse into one undo()/redo() unit, verified via text
    // and marks (block-kind undo tracking is a separate, pre-existing gap;
    // the real wasm/core editor's `insert_table` test covers block-kind
    // batching fully — see editor.rs's `begin_end_undo_group_...` tests).
    const ed = new WgEditor();
    ed.load('x', 1);
    const before = ed.text(0, ed.len());
    applyIR(
      ed,
      1,
      1,
      [
        { kind: PARAGRAPH, inlines: [{ text: 'a', marks: 0 }] },
        { kind: PARAGRAPH, inlines: [{ text: 'BOLD', marks: BOLD }] },
      ],
      1,
      1,
    );
    assert.equal(ed.text(0, ed.len()), 'xa\nBOLD');
    assert.equal(ed.marksAt(ed.len()), BOLD);

    // The insert + toggleMark calls applyIR issues are wrapped in one
    // beginUndoGroup/endUndoGroup transaction — one undo() unwinds all of
    // them together, not one press per mutation.
    const caret = ed.undo();
    assert.equal(ed.text(0, ed.len()), before);
    assert.notEqual(caret, -1);
    assert.equal(ed.undo(), -1, 'nothing left to undo: the whole paste was one group');

    // And one redo() reinstates everything together.
    ed.redo();
    assert.equal(ed.text(0, ed.len()), 'xa\nBOLD');
    assert.equal(ed.marksAt(ed.len()), BOLD);
  });
});

describe('round-trip: IR -> irToHtml -> parse -> applyIR', () => {
  test('editor text, per-line kinds, and mark spans all survive the round-trip', () => {
    const original = [
      { kind: H1, inlines: [{ text: 'Heading', marks: 0 }] },
      {
        kind: PARAGRAPH,
        inlines: [
          { text: 'plain ', marks: 0 },
          { text: 'bold', marks: BOLD },
          { text: ' ', marks: 0 },
          { text: 'ital', marks: ITALIC },
        ],
      },
      { kind: QUOTE, inlines: [{ text: 'a quote', marks: 0 }] },
      { kind: BULLET, inlines: [{ text: 'one', marks: 0 }] },
      { kind: BULLET, inlines: [{ text: 'two', marks: 0 }] },
      { kind: ORDERED, inlines: [{ text: 'first', marks: 0 }] },
      { kind: ORDERED, inlines: [{ text: 'second', marks: 0 }] },
      { kind: CODE, inlines: [{ text: 'code line', marks: CODE }] }, // block-code whose text also carries the code mark
    ];

    const html = irToHtml(original);
    const parsed = htmlToIR(parseHtml(html));

    const ed = new WgEditor();
    ed.load('', 0);
    applyIR(ed, 0, 0, parsed, 1, 1);

    assert.equal(
      ed.text(0, ed.len()),
      'Heading\nplain bold ital\na quote\none\ntwo\nfirst\nsecond\ncode line',
    );
    assert.deepEqual(
      ed.blocks(0, ed.blockCount()).map((b) => b.kind),
      [H1, PARAGRAPH, QUOTE, BULLET, BULLET, ORDERED, ORDERED, CODE],
    );
    // paragraph line: plain(6) / bold(4) / space(1) / ital(4)
    assert.deepEqual(markRuns(ed, 1), [
      [6, 0],
      [4, BOLD],
      [1, 0],
      [4, ITALIC],
    ]);
    // A code block is already code: the inline code mark inside <pre> is
    // not kept, so pasted code never carries a redundant mark.
    assert.deepEqual(markRuns(ed, 7), [[9, 0]]);
  });
});
