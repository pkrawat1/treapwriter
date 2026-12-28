// Builds the website into dist-site, or the folder named: the front page of
// site/, the guides of docs/ as pages, and the files of the editor that they
// load, in the places they have in the repository. Every address is relative,
// so the folder works under any path. Needs web/pkg (scripts/build-wasm.sh).
//
//   node scripts/build-site.mjs && python3 web/e2e/serve.py 8737 dist-site
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubSlug } from '../web/src/anchors.js';
import { irToHtml } from '../web/src/clipboard-html.js';
import { parseClipboardHtml } from '../web/src/clipboard-parse.js';
import { markdownToHtml } from '../web/src/export/md-import.js';
import { tokenizeCode } from '../web/src/plugins/code-highlight.js';
import { parseHtml } from '../web/test/html-parse.mjs';
import { flowchart } from './flowchart.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(process.argv[2] ?? join(REPO, 'dist-site'));
const GITHUB = 'https://github.com/pkrawat1/treapwriter';
const GUIDES = [
  { name: 'usage', menu: 'Using it', description: 'How to put Treapwriter in a web page: options, saving, collaboration, files, colours, security and keys.' },
  { name: 'plugins', menu: 'Plugins', description: 'How to extend Treapwriter with keys, typing rules, painted text, buttons and objects of your own.' },
  { name: 'internals', menu: 'Internals', description: 'How the core, the view and the server of Treapwriter work, for those who change them.' },
];

const read = (path) => readFileSync(join(REPO, path), 'utf8');
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unescape = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[n]);
const fail = (message) => {
  throw new Error(`build-site: ${message}`);
};

// --- what is copied

const taken = new Set();

// The mock core is for tests, and only they ask for it.
const LEFT_OUT = new Set(['web/src/mock-editor.js']);
const MODULE = /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\bnew URL\(\s*['"]([^'"]+)['"],\s*import\.meta\.url/gm;
const SHEET = /@import\s+url\(['"]?([^'")]+)['"]?\)/g;

// Takes `path` and every file that it names. Returns the modules it cannot
// run without, itself among them.
function take(path, needed = new Set()) {
  if (needed.has(path) || LEFT_OUT.has(path)) return needed;
  if (!existsSync(join(REPO, path))) fail(`${path} is missing${path.startsWith('web/pkg/') ? ', run scripts/build-wasm.sh first' : ''}`);
  taken.add(path);
  if (/\.m?js$/.test(path)) needed.add(path);
  const beside = (name) => posix.join(posix.dirname(path), name);
  if (path.endsWith('.js')) {
    for (const [, from, bare, lazy, file] of read(path).matchAll(MODULE)) take(beside(from ?? bare ?? lazy ?? file), from ?? bare ? needed : new Set());
  } else if (path.endsWith('.css')) {
    for (const [, name] of read(path).matchAll(SHEET)) take(beside(name));
  }
  return needed;
}

// --- code

function paintJs(code) {
  let html = '';
  let at = 0;
  for (const { from, to, cls } of tokenizeCode(code)) {
    html += `${escape(code.slice(at, from))}<span class="${cls.replace('tpw-code-', 'c-')}">${escape(code.slice(from, to))}</span>`;
    at = to;
  }
  return html + escape(code.slice(at));
}

function paint(code, lang) {
  if (lang === 'js') return paintJs(code);
  if (lang !== 'html') return escape(code);
  return code.split(/(<script\b[^>]*>[\s\S]*?<\/script>)/).map((part) => {
    const m = /^(<script\b[^>]*>)([\s\S]*)(<\/script>)$/.exec(part);
    return m ? escape(m[1]) + paintJs(m[2]) + escape(m[3]) : escape(part);
  }).join('');
}

const codeBlock = (code, lang, title = '') => `<div class="code">${title ? `<p class="file">${title}</p>` : ''}<button type="button" class="copy" hidden>Copy</button><pre><code>${paint(code, lang)}</code></pre></div>`;

const sourceUrl = (path) => `${GITHUB}/${statSync(join(REPO, path)).isDirectory() ? 'tree' : 'blob'}/main/${path}`;

// --- the pages

function page({ path, title, description, head, body }) {
  const root = posix.relative(posix.dirname(path), '.') ? `${posix.relative(posix.dirname(path), '.')}/` : '';
  const items = [
    ['index.html', 'Examples'],
    ...GUIDES.map((g) => [`docs/${g.name}.html`, g.menu]),
  ].map(([to, name]) => `<a href="${to === 'index.html' ? root || './' : root + to}"${to === path ? ' aria-current="page"' : ''}>${name}</a>`);
  const fill = { root, home: root || './', title, description, head, menu: [...items, `<a href="${GITHUB}">Source</a>`].join(''), body };
  write(path, read('site/page.html').replace(/\{\{(\w+)\}\}/g, (_, name) => fill[name] ?? fail(`site/page.html asks for ${name}`)));
}

function write(path, text) {
  mkdirSync(dirname(join(OUT, path)), { recursive: true });
  writeFileSync(join(OUT, path), text);
}

const sheet = (path, root = '') => `<link rel="stylesheet" href="${root}${path}">`;

// What a reader of an example has to know to run it elsewhere.
function howToRun(path) {
  const link = (p) => `<a href="${sourceUrl(p)}">${p}</a>`;
  const own = [...read(path).matchAll(MODULE)].map((m) => posix.join(posix.dirname(path), m.slice(1).find(Boolean))).filter((p) => p.startsWith('site/'));
  const sheets = ['web/treapwriter.css', ...(path.endsWith('/collab.js') ? ['web/dom-collab.css'] : [])];
  return `<p class="note">This page calls <code>start</code> with an empty element that has a height. ${own.length ? `The example also loads ${own.map(link).join(' and ')}. ` : ''}In a page of yours, correct the paths and link ${sheets.map(link).join(' and ')}.</p>`;
}

function frontPage() {
  const examples = [];
  const body = read('site/index.html').replace(/\{\{example (\w+)([^}]*)\}\}/g, (_, name, more) => {
    const files = [`site/examples/${name}.js`, ...more.trim().split(/\s+/).filter(Boolean)];
    examples.push(files[0]);
    const code = files.map((f) => codeBlock(read(f).trimEnd(), 'js', `<a href="${sourceUrl(f)}">${f}</a>`)).join('');
    return `<div class="stage" data-example="${name}"><noscript>The editor needs JavaScript.</noscript></div>
<div class="under"><button type="button" class="again" hidden>Start afresh</button>
<details><summary>The code</summary>${howToRun(files[0])}${code}</details></div>`;
  });
  // The browser would find these one import after another, each a trip to the
  // server and back. The first example needs all of them at once.
  const first = [...take('site/front.js'), ...take(examples[0])];
  for (const e of examples) take(e);
  const sheets = ['web/treapwriter.css', 'web/dom-collab.css'];
  for (const s of sheets) take(s);
  const flat = [...read(sheets[0]).matchAll(SHEET)].map((m) => `web/${m[1]}`);
  page({
    path: 'index.html',
    title: 'Treapwriter, a word processor for web pages',
    description: 'An open source word processor for web pages that several people can write in at once. Try it here: everything runs in the browser.',
    head: [
      ...[...flat, sheets[1], 'site/site.css'].map((s) => sheet(s)),
      ...[...new Set([...first, 'web/pkg/treapwriter_wasm.js'])].map((m) => `<link rel="modulepreload" href="${m}">`),
      '<link rel="preload" as="fetch" type="application/wasm" crossorigin href="web/pkg/treapwriter_wasm_bg.wasm">',
      '<script type="module" src="site/front.js"></script>',
    ].join('\n'),
    body,
  });
  taken.delete('web/treapwriter.css'); // its sheets are linked one by one
}

const slugsOf = (md) => {
  const seen = new Map();
  return new Set([...markdownToHtml(md).matchAll(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/gs)].map((m) => githubSlug(unescape(m[1].replace(/<[^>]*>/g, '')), seen)));
};

// Where a link in docs/`name`.md leads from the page made of it. Each has to
// lead somewhere.
function linkFrom(name, href) {
  if (/^[a-z]+:/i.test(href)) return href;
  const [file, anchor = ''] = href.split('#');
  const path = file ? posix.join('docs', file) : `docs/${name}.md`;
  if (!existsSync(join(REPO, path))) fail(`docs/${name}.md links to ${href}, which is not there`);
  if (anchor && !slugsOf(read(path)).has(anchor)) fail(`docs/${name}.md links to ${href}, and ${path} has no such heading`);
  const hash = anchor && `#${anchor}`;
  const guide = GUIDES.find((g) => `docs/${g.name}.md` === path);
  if (guide) return file ? `${guide.name}.html${hash}` : hash;
  return sourceUrl(path) + hash;
}

// The guide as the editor itself reads and writes it, then what a page needs
// beyond a document: links to other files, names on the headings, frames for
// code and tables.
function guideHtml(name) {
  // Only a whole address counts as a link in a document, so the others go
  // through as addresses of a host that does not exist.
  const NOWHERE = 'https://link.invalid/';
  const links = [];
  const html = markdownToHtml(read(`docs/${name}.md`)).replace(/(<a\b[^>]*?\bhref=")([^"]*)"/g, (_, before, href) => {
    links.push(linkFrom(name, unescape(href)));
    return `${before}${NOWHERE}${links.length - 1}"`;
  });
  const seen = new Map();
  const headings = [];
  let title = '';
  const body = irToHtml(parseClipboardHtml(html, parseHtml))
    .replace(/<pre(?: data-lang="(\w*)")?><code[^>]*>([\s\S]*?)<\/code><\/pre>/g, (_, lang, code) => (
      lang === 'mermaid' ? `<div class="wide">${flowchart(unescape(code))}</div>` : codeBlock(unescape(code), lang)))
    .replace(/<h([1-6])>(.*?)<\/h\1>/gs, (_, level, words) => {
      const id = githubSlug(unescape(words.replace(/<[^>]*>/g, '')), seen);
      if (level === '1') title = unescape(words);
      if (level === '2' || level === '3') headings.push({ level, id, words });
      return `<h${level} id="${id}">${words}${level === '1' ? '' : ` <a class="anchor" href="#${id}" aria-label="Link to this heading"></a>`}</h${level}>`;
    })
    .replace(/<table[^>]*>/g, '<div class="wide"><table>').replace(/<\/table>/g, '</table></div>')
    .replace(/<(t[dh])\b[^>]*?( scope="\w+")?[^>]*><p>(.*?)<\/p><\/\1>/gs, (_, tag, scope = '', words) => (
      words === '<br>' && tag === 'th' ? '<td></td>' : `<${tag}${scope}>${words === '<br>' ? '' : words}</${tag}>`))
    .replaceAll(new RegExp(`${NOWHERE}(\\d+)`, 'g'), (_, n) => escape(links[n]))
    // The contents beside the text say the same.
    .replace(/<ul>(?:<li><a href="#[^"]*">[^<]*<\/a><\/li>)+<\/ul>/, '');
  if (/link\.invalid|\sstyle=|tpw-/.test(body.replace(/<pre>[\s\S]*?<\/pre>|<code>.*?<\/code>/g, ''))) fail(`docs/${name}.md came out with something of the editor's in it`);
  const lost = links.filter((l) => !body.includes(`href="${escape(l)}"`) && !headings.some((h) => l === `#${h.id}`));
  if (lost.length) fail(`docs/${name}.md lost its links to ${lost.join(', ')}`);
  return { title, body, headings };
}

function contents(headings) {
  let list = '';
  let deep = false;
  for (const [i, { level, id, words }] of headings.entries()) {
    if (level === '3' && !deep) list = `${list.slice(0, -5)}<ul>`;
    if (level === '2' && deep) list += '</ul></li>';
    deep = level === '3';
    list += `<li><a href="#${id}">${words.replace(/<\/?a\b[^>]*>/g, '')}</a></li>`;
    if (i === headings.length - 1 && deep) list += '</ul></li>';
  }
  return `<nav class="contents" aria-label="On this page"><details><summary>On this page</summary><ul>${list}</ul></details></nav>`;
}

function guidePages() {
  for (const [i, { name, menu, description }] of GUIDES.entries()) {
    const { title, body, headings } = guideHtml(name);
    const next = GUIDES[i + 1];
    page({
      path: `docs/${name}.html`,
      title: `${title} - Treapwriter`,
      description,
      head: `${sheet('site/site.css', '../')}\n<script type="module" src="../site/docs.js"></script>`,
      body: `<div class="guide">${contents(headings)}
<main id="main" class="prose" tabindex="-1">
${body}
<p class="end">${next ? `Next: <a href="${next.name}.html">${next.menu}</a>. ` : ''}This page is made from <a href="${sourceUrl(`docs/${name}.md`)}">docs/${name}.md</a>.</p>
</main></div>`,
    });
  }
  page({
    path: 'docs/index.html',
    title: 'Guides - Treapwriter',
    description: 'The guides to Treapwriter.',
    head: sheet('site/site.css', '../'),
    body: `<main id="main" class="prose alone" tabindex="-1"><h1>Guides</h1><ul>${GUIDES.map((g) => `<li><a href="${g.name}.html">${g.menu}</a><br />${g.description}</li>`).join('')}</ul></main>`,
  });
}

// An earlier site goes, and nothing else that somebody named by mistake.
if (existsSync(OUT) && readdirSync(OUT).length && !existsSync(join(OUT, '.nojekyll'))) fail(`${OUT} holds something that is no site`);
rmSync(OUT, { recursive: true, force: true });
frontPage();
guidePages();
for (const path of ['site/site.css', 'site/theme.js', 'site/icon.svg', 'site/docs.js']) take(path);
for (const path of taken) {
  mkdirSync(dirname(join(OUT, path)), { recursive: true });
  copyFileSync(join(REPO, path), join(OUT, path));
}
// Without it GitHub Pages runs the folder through Jekyll.
write('.nojekyll', '');
const size = [...taken].reduce((n, path) => n + statSync(join(REPO, path)).size, 0);
console.log(`${relative(process.cwd(), OUT) || '.'}: ${taken.size} files, ${(size / 1e6).toFixed(1)} MB, and ${GUIDES.length + 2} pages`);
