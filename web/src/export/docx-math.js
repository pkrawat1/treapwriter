// Formulas in a .docx, both ways: the LaTeX the editor shows (plugins/
// math-render.js) and Word's own equations (OMML). Word can say much more
// than the editor can show, so reading ends in the same small tree the
// LaTeX parses to, with what has no place in it written out in a line.
import { parseMath, SYMBOLS } from '../plugins/math-render.js';
import { MARK_SUB, MARK_SUP } from '../clipboard-ir.js';
import { child, children, valOf } from './docx-xml.js';

// Operators that take limits and a term, those with the limits above and
// below first. The other kind has them beside it.
const STACKED = '\u2211\u220f\u2210\u22c2\u22c3\u22c1\u22c0';
const BESIDE = '\u222b\u222c\u222d\u222e\u222f\u2230';
// Where the term of such an operator ends.
const TERM_END = /[=<>+\-\u2212\u00b1,;:\u2192\u2264\u2265\u2260]/;
const FUNCTIONS = new Set(['sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'sinh', 'cosh', 'tanh', 'arcsin', 'arccos', 'arctan', 'log', 'ln', 'exp', 'det', 'gcd', 'mod', 'lim', 'max', 'min', 'sup', 'inf']);
const LIMITS = new Set(['lim', 'max', 'min', 'sup', 'inf']);
// Stands for an empty base, which Word would draw a dotted box for.
const NOTHING = '\u200b';

// --- writing

const FONT = '<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/></w:rPr>';
const CTRL = `<m:ctrlPr>${FONT}</m:ctrlPr>`;

function runs(text, escape) {
  let x = '';
  // Word sets letters in italics, but not the name of a function.
  for (const part of text.split(/([A-Za-z]{2,})/)) {
    if (!part) continue;
    x += `<m:r>${FUNCTIONS.has(part) ? '<m:rPr><m:sty m:val="p"/></m:rPr>' : ''}${FONT}<m:t xml:space="preserve">${escape(part)}</m:t></m:r>`;
  }
  return x;
}

// `text` as what comes before the base of a script and that base: a script
// goes with a whole number or function name, else with one character.
function splitBase(text) {
  const word = /[A-Za-z]+\s*$/.exec(text);
  if (word && FUNCTIONS.has(word[0].trim())) return [text.slice(0, word.index), word[0]];
  const m = /(?:\d+(?:\.\d+)?|\S\p{M}*)\s*$/u.exec(text);
  return m ? [text.slice(0, m.index), m[0]] : [text, ''];
}

// A sequence of nodes as OMML. `escape` makes text safe in XML.
function sequence(nodes, escape) {
  const inner = (list) => sequence(list, escape);
  // { text }, { xml }, or { big, sub, sup } for an operator that still needs
  // the term it applies to.
  const parts = [];
  nodes.forEach((node, i) => {
    if (node.t === 'text' || node.t === 'sym') {
      const last = parts.at(-1);
      if (last?.text !== undefined) last.text += node.s;
      else parts.push({ text: node.s });
    } else if (node.t === 'frac') {
      parts.push({ xml: `<m:f><m:fPr>${CTRL}</m:fPr><m:num>${inner(node.num)}</m:num><m:den>${inner(node.den)}</m:den></m:f>` });
    } else if (node.t === 'sqrt') {
      const root = parts.at(-1)?.degree;
      if (root) parts.pop();
      parts.push({ xml: `<m:rad><m:radPr>${root ? '' : '<m:degHide m:val="1"/>'}${CTRL}</m:radPr>${root ? `<m:deg>${root}</m:deg>` : '<m:deg/>'}<m:e>${inner(node.arg)}</m:e></m:rad>` });
    } else {
      const script = {};
      let base = node;
      while ((base.t === 'sup' || base.t === 'sub') && !script[base.t]) {
        script[base.t] = inner(base.arg);
        base = base.base;
      }
      const { sub, sup } = script;
      let word = '';
      let e;
      if (base.t === 'text' || base.t === 'sym') {
        const [before, own] = splitBase(base.s);
        if (before) parts.push({ text: before });
        word = own;
        if (!word && sup && !sub && nodes[i + 1]?.t === 'sqrt') {
          parts.push({ degree: sup });
          return;
        }
        if (word && (STACKED + BESIDE).includes(word.trim())) {
          parts.push({ big: word.trim(), sub, sup });
          return;
        }
        e = runs(word || NOTHING, escape);
      } else e = inner([base]);
      if (sub && !sup && LIMITS.has(word.trim())) parts.push({ xml: `<m:limLow><m:limLowPr>${CTRL}</m:limLowPr><m:e>${e}</m:e><m:lim>${sub}</m:lim></m:limLow>` });
      else parts.push({ xml: scripts(e, sub, sup) });
    }
  });
  // The last operator first, as it can be in the term of the one before it.
  for (let i = parts.length - 1; i >= 0; i--) {
    const { big, sub, sup } = parts[i];
    if (!big) continue;
    const [term, used] = termAfter(parts, i, escape);
    parts.splice(i, 1 + used, { xml: term ? nary(big, sub, sup, term) : scripts(runs(big, escape), sub, sup) });
  }
  return parts.map((part) => part.xml ?? runs(part.text, escape)).join('');
}

function scripts(e, sub, sup) {
  const tag = sub && sup ? 'sSubSup' : sub ? 'sSub' : 'sSup';
  return `<m:${tag}><m:${tag}Pr>${CTRL}</m:${tag}Pr><m:e>${e}</m:e>${sub ? `<m:sub>${sub}</m:sub>` : ''}${sup ? `<m:sup>${sup}</m:sup>` : ''}</m:${tag}>`;
}

const nary = (sign, sub, sup, term) => `<m:nary><m:naryPr><m:chr m:val="${sign}"/><m:limLoc m:val="${STACKED.includes(sign) ? 'undOvr' : 'subSup'}"/>${sub ? '' : '<m:subHide m:val="1"/>'}${sup ? '' : '<m:supHide m:val="1"/>'}${CTRL}</m:naryPr>`
  + `<m:sub>${sub ?? ''}</m:sub><m:sup>${sup ?? ''}</m:sup><m:e>${term}</m:e></m:nary>`;

// The OMML of the term after part `i` and how many parts went into it. Text
// that ends the term in its middle is cut there.
function termAfter(parts, i, escape) {
  let xml = '';
  let used = 0;
  let any = false;
  for (const part of parts.slice(i + 1)) {
    if (part.text === undefined) {
      xml += part.xml;
      any = true;
      used++;
      continue;
    }
    const end = part.text.search(TERM_END);
    const own = end < 0 ? part.text : part.text.slice(0, end);
    xml += runs(own, escape);
    any ||= /\S/.test(own);
    if (end >= 0) {
      if (any) part.text = part.text.slice(end);
      break;
    }
    used++;
  }
  return [any ? xml : '', used];
}

const known = (nodes) => nodes.every((n) => (n.t === 'text' ? !n.s.includes('\\')
  : known([...(n.num ?? []), ...(n.den ?? []), ...(n.arg ?? []), ...(n.base ? [n.base] : [])])));

// The LaTeX of a formula as an m:oMath, or null for what the editor can only
// show as it is written, which is best left so.
export function latexToOmml(src, escape) {
  const { ok, nodes } = parseMath(src.replace(/\s+/g, ' ').trim());
  if (!ok || !nodes.length || !known(nodes)) return null;
  return `<m:oMath>${sequence(nodes, escape)}</m:oMath>`;
}

// --- reading

const text = (s) => ({ t: 'text', s });
const isText = (nodes) => nodes.every((n) => n.t === 'text');
const textOf = (nodes) => nodes.map((n) => n.s).join('');
// Operators that only say how to read what is around them, and our NOTHING.
const INVISIBLE = /[\u2061-\u2064\u200b]/g;

class Reader {
  constructor({ deleted = false } = {}) {
    // Reads what is tracked as deleted too.
    this.deleted = deleted;
    // Whether some of it had to be written out in a line.
    this.simplified = false;
  }

  all(node) {
    return node ? node.kids.flatMap((el) => (typeof el === 'string' ? [] : this.one(el))) : [];
  }

  arg(node, name) {
    return this.all(child(node, name));
  }

  // `nodes` as one operand of a line.
  _operand(nodes) {
    return isText(nodes) && /^\s*[\p{L}\p{N}.]*\s*$/u.test(textOf(nodes)) ? nodes : [text('('), ...nodes, text(')')];
  }

  _script(base, sub, sup) {
    let out = base.length === 1 ? base[0] : { t: 'group', nodes: base };
    if (sub?.length) out = { t: 'sub', base: out, arg: sub };
    if (sup?.length) out = { t: 'sup', base: out, arg: sup };
    return out.t === 'group' ? base : [out];
  }

  _joined(lists, between) {
    return lists.flatMap((list, i) => (i ? [text(between), ...list] : list));
  }

  // A mark over or under `nodes`, as a character that joins the one before.
  _marked(nodes, mark, each) {
    const s = isText(nodes) ? textOf(nodes) : '';
    const chars = s.match(/\P{M}\p{M}*/gu) ?? [];
    if (mark && s && (each || chars.length === 1)) return [text(chars.map((c) => c + mark).join('').normalize('NFC'))];
    this.simplified = true;
    return nodes;
  }

  one(el) {
    const pr = child(el, `${el.name}Pr`);
    const e = () => this.arg(el, 'e');
    switch (el.name) {
      case 't':
        return [text(el.kids.filter((k) => typeof k === 'string').join('').normalize('NFKC').replace(INVISIBLE, '').replace(/\s/g, ' '))];
      case 'tab':
      case 'br':
      case 'cr':
        return [text(' ')];
      case 'r':
        return !this.deleted && (child(el, 'del') ?? child(el, 'moveFrom')) ? [] : this.all(el);
      case 'f': {
        const [num, den] = [this.arg(el, 'num'), this.arg(el, 'den')];
        const type = valOf(pr, 'type') ?? 'bar';
        if (type === 'bar') return [{ t: 'frac', num, den }];
        if (type !== 'noBar') return [...this._operand(num), text('/'), ...this._operand(den)];
        this.simplified = true;
        return [...num, text(' over '), ...den];
      }
      case 'rad': {
        const deg = isOn(pr, 'degHide') ? [] : this.arg(el, 'deg');
        return [...(deg.length ? this._script([text('')], null, deg) : []), { t: 'sqrt', arg: e() }];
      }
      case 'sSup':
        return this._script(e(), null, this.arg(el, 'sup'));
      case 'sSub':
        return this._script(e(), this.arg(el, 'sub'), null);
      case 'sSubSup':
        return this._script(e(), this.arg(el, 'sub'), this.arg(el, 'sup'));
      case 'sPre':
        return [...this._script([text('')], this.arg(el, 'sub'), this.arg(el, 'sup')), ...e()];
      case 'limLow':
        return this._script(e(), this.arg(el, 'lim'), null);
      case 'limUpp':
        return this._script(e(), null, this.arg(el, 'lim'));
      case 'nary': {
        const sign = [text(valOf(pr, 'chr') ?? '\u222b')];
        return [...this._script(sign, isOn(pr, 'subHide') ? null : this.arg(el, 'sub'), isOn(pr, 'supHide') ? null : this.arg(el, 'sup')), ...e()];
      }
      case 'd':
        return [text(valOf(pr, 'begChr') ?? '('), ...this._joined(children(el, 'e').map((x) => this.all(x)), valOf(pr, 'sepChr') ?? '|'), text(valOf(pr, 'endChr') ?? ')')];
      case 'func': {
        const arg = e();
        const first = arg[0]?.t === 'text' ? arg[0].s : '';
        return [...this.arg(el, 'fName'), ...(/^[\p{L}\p{N}]/u.test(first) || (arg.length && arg[0].t !== 'text') ? [text(' ')] : []), ...arg];
      }
      case 'acc': {
        const mark = valOf(pr, 'chr') ?? '\u0302';
        return this._marked(e(), /^\p{M}$/u.test(mark) ? mark : '', false);
      }
      case 'bar':
        return this._marked(e(), valOf(pr, 'pos') === 'top' ? '\u0305' : '\u0332', true);
      case 'phant':
        return child(pr, 'show') && !isOn(pr, 'show') ? [] : e();
      case 'groupChr':
      case 'borderBox':
        this.simplified = true;
        return e();
      case 'eqArr':
        this.simplified = true;
        return this._joined(this.rows(el), '; ');
      case 'm':
        this.simplified = true;
        return this._joined(children(el, 'mr').map((mr) => this._joined(children(mr, 'e').map((x) => this.all(x)), ', ')), '; ');
      case 'del':
      case 'moveFrom':
        return this.deleted ? this.all(el) : [];
      case 'drawing':
      case 'pict':
      case 'instrText':
        return [];
      default:
        return /Pr$/.test(el.name) ? [] : this.all(el);
    }
  }

  // The equations of an array, without the marks that line them up.
  rows(array) {
    return children(array, 'e').map((e) => unaligned(this.all(e))).filter((row) => row.length);
  }
}

const isOn = (pr, name) => {
  const el = child(pr, name);
  return Boolean(el) && !['0', 'false', 'off'].includes(el.attrs.val);
};

const unaligned = (nodes) => nodes.map((n) => (n.t === 'text' ? text(n.s.replace(/&/g, '')) : n)).filter((n) => n.t !== 'text' || n.s);

const COMMANDS = new Map(Object.entries(SYMBOLS).map(([name, sign]) => [sign, `\\${name}`]));
// After a command, until it is known whether a letter follows.
const END = '\0';

function latexOf(nodes) {
  return nodes.map((n) => {
    switch (n.t) {
      case 'text':
        return [...n.s].map((c) => (COMMANDS.has(c) ? COMMANDS.get(c) + END : /[{}_$%&#]/.test(c) ? `\\${c}` : { '^': '\u02c6', '\\': '\u2216' }[c] ?? c)).join('');
      case 'frac':
        return `\\frac{${latexOf(n.num)}}{${latexOf(n.den)}}`;
      case 'sqrt':
        return `\\sqrt{${latexOf(n.arg)}}`;
      case 'group':
        return latexOf(n.nodes);
      default: {
        const arg = latexOf(n.arg);
        return `${latexOf([n.base]) || '{}'}${n.t === 'sup' ? '^' : '_'}${/^[^{}\\^_$\s]$/.test(arg) ? arg : `{${arg}}`}`;
      }
    }
  }).join('');
}

// Text with scripts, for a line that has other text in it: [text, mark] pairs.
function lineOf(nodes) {
  const flat = (list) => lineOf(list).map(([s, mark]) => (mark ? `${mark === MARK_SUP ? '^' : '_'}(${s})` : s)).join('');
  const operand = (list) => {
    const s = flat(list);
    return /^\s*[\p{L}\p{N}.]*\s*$/u.test(s) ? s : `(${s})`;
  };
  return nodes.flatMap((n) => {
    switch (n.t) {
      case 'text':
        return [[n.s, 0]];
      case 'frac':
        return [[`${operand(n.num)}/${operand(n.den)}`, 0]];
      case 'sqrt':
        return [[`\u221a${operand(n.arg)}`, 0]];
      case 'group':
        return lineOf(n.nodes);
      default:
        return [...lineOf([n.base]), [flat(n.arg), n.t === 'sup' ? MARK_SUP : MARK_SUB]];
    }
  }).filter(([s]) => s);
}

// An m:oMath as the LaTeX of the formulas in it, more than one only where it
// is an array of equations. `simplified` says that some of its layout is gone.
// What is tracked as deleted is left out unless `deleted` is set.
export function ommlToLatex(oMath, opts) {
  const reader = new Reader(opts);
  const own = oMath.kids.filter((el) => el.name && !/Pr$/.test(el.name));
  const lists = own.length === 1 && own[0].name === 'eqArr' ? reader.rows(own[0]) : [reader.all(oMath)];
  const formulas = lists.map((nodes) => latexOf(nodes).replace(/(\\[a-z]+)\0(?=[A-Za-z])/g, '{$1}').replaceAll(END, '').trim()).filter(Boolean);
  return { formulas, simplified: reader.simplified || formulas.some((f) => !parseMath(f).ok) };
}

// An m:oMath as text for the middle of a line: [text, mark] pairs.
export const ommlToLine = (oMath) => lineOf(new Reader().all(oMath));
