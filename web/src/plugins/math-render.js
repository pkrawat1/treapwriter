// Pure recursive-descent parser for a small LaTeX subset, producing a node
// tree for the math widget (Task 9) to build DOM from. No DOM code here --
// see table-model.js for the same "pure data in, pure data out" convention.
//
// Grammar: \frac{A}{B}, \sqrt{A}, X^{A}/X^c, X_{A}/X_c, \name (SYMBOLS
// lookup; unknown -> literal text), {...} transparent grouping, \{ \} \_ \$
// \% \& \# for those characters themselves, everything else is a contiguous
// text run. ^/_ bind to whatever node was most
// recently pushed into the sequence currently being built (an empty text
// node if nothing precedes) -- popping and rewrapping it as the sup/sub's
// base is what makes a_{ij}^{2} nest sup(sub(...)) instead of producing two
// siblings: the sup sees the just-built sub node as "the immediately
// preceding node", not the original `a`. {}^3 has an empty base wherever it
// is, which is how a script goes in front of what it belongs to.
//
// Every syntax error (unterminated group/frac/sqrt, dangling ^/_, a stray
// unmatched '}', depth cap exceeded) throws a ParseError, caught ONLY at
// the top of parseMath -- so a failure anywhere in the recursion always
// discards the whole in-progress tree in favor of the one documented
// fallback shape, never a partial tree. The catch is deliberately broad
// (any Error, not just ParseError) so a latent bug here degrades to the
// same safe fallback instead of violating the "never throws" contract.

const MAX_DEPTH = 32;

class ParseError extends Error {}

// \sqrt has no entry here by design -- it is only ever produced as a
// structural {t:'sqrt', arg} node, never via symbol lookup.
export const SYMBOLS = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ',
  eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ',
  nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  sum: '∑', int: '∫', infty: '∞', cdot: '·', times: '×', pm: '±',
  leq: '≤', geq: '≥', neq: '≠', rightarrow: '→',
};

const ESCAPED = '{}_$%&#';

function isAsciiLetter(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

// Reads the maximal run of ASCII letters following a '\' already known to
// be at state.pos. Maximal munch matters both for reserved words (an
// input like '\fractional' must not be mistaken for '\frac' + stray text
// 'ional') and for SYMBOLS lookups ('\etax' is not '\eta' + text 'x').
// Returns the name and advances past it; if no letters follow at all (a
// stray '\' right before a digit, whitespace, or end of input),
// advances past just the backslash and returns null so the caller treats
// it as one literal '\' character rather than a hard parse error -- this
// keeps the parser total over arbitrary/fuzzed input instead of failing
// outright on every bare backslash.
function readCommandName(state) {
  const start = state.pos + 1;
  let i = start;
  while (i < state.src.length && isAsciiLetter(state.src[i])) i++;
  if (i === start) {
    state.pos += 1;
    return null;
  }
  state.pos = i;
  return state.src.slice(start, i);
}

// Consumes a '{...}' group at state.pos, recursing at depth+1. Shared by
// bare grouping and every brace-delimited argument (frac's two, sqrt's
// one, sup/sub's brace form) -- one depth-checked choke point, so the cap
// applies uniformly by construction rather than needing to be re-derived
// (and potentially gotten wrong) per construct.
function parseGroup(state, depth) {
  state.pos++; // consume '{'
  const nextDepth = depth + 1;
  if (nextDepth > MAX_DEPTH) throw new ParseError('max nesting depth exceeded');
  const nodes = parseSequence(state, nextDepth);
  if (state.src[state.pos] !== '}') throw new ParseError('unterminated group');
  state.pos++; // consume '}'
  return nodes;
}

function parseFrac(state, depth) {
  if (state.src[state.pos] !== '{') throw new ParseError('\\frac missing numerator');
  const num = parseGroup(state, depth);
  if (state.src[state.pos] !== '{') throw new ParseError('\\frac missing denominator');
  const den = parseGroup(state, depth);
  return { t: 'frac', num, den };
}

function parseSqrt(state, depth) {
  if (state.src[state.pos] !== '{') throw new ParseError('\\sqrt missing argument');
  const arg = parseGroup(state, depth);
  return { t: 'sqrt', arg };
}

// The argument of ^/_: a brace group, or exactly one raw character taken
// verbatim (x^2, x^n) -- never itself re-parsed as a command, so x^\alpha
// would take '\' as the literal one-character argument, not the symbol.
function parseSupSubArg(state, depth) {
  if (state.pos >= state.src.length) throw new ParseError('dangling ^/_ with no argument');
  if (state.src[state.pos] === '{') return parseGroup(state, depth);
  const ch = state.src[state.pos];
  state.pos++;
  return [{ t: 'text', s: ch }];
}

// Parses a flat run of sibling nodes at the given depth, stopping at a '}'
// (left unconsumed -- parseGroup or parseMath's own end-of-input check
// decides whether that '}' was expected) or end of input.
function parseSequence(state, depth) {
  const nodes = [];
  let text = '';
  const flush = () => {
    if (text) { nodes.push({ t: 'text', s: text }); text = ''; }
  };

  while (state.pos < state.src.length) {
    const ch = state.src[state.pos];

    if (ch === '}') break;

    if (ch === '{') {
      flush();
      const group = parseGroup(state, depth);
      const next = state.src[state.pos];
      if (!group.length && (next === '^' || next === '_')) group.push({ t: 'text', s: '' });
      for (const n of group) nodes.push(n);
      continue;
    }

    if (ch === '^' || ch === '_') {
      flush();
      state.pos++;
      const base = nodes.length ? nodes.pop() : { t: 'text', s: '' };
      const arg = parseSupSubArg(state, depth);
      nodes.push({ t: ch === '^' ? 'sup' : 'sub', base, arg });
      continue;
    }

    if (ch === '\\') {
      const next = state.src[state.pos + 1];
      if (next !== undefined && ESCAPED.includes(next)) {
        text += next;
        state.pos += 2;
        continue;
      }
      const name = readCommandName(state);
      if (name === null) { text += '\\'; continue; }
      if (name === 'frac') { flush(); nodes.push(parseFrac(state, depth)); continue; }
      if (name === 'sqrt') { flush(); nodes.push(parseSqrt(state, depth)); continue; }
      flush();
      nodes.push(Object.prototype.hasOwnProperty.call(SYMBOLS, name)
        ? { t: 'sym', s: SYMBOLS[name] }
        : { t: 'text', s: '\\' + name });
      continue;
    }

    text += ch;
    state.pos++;
  }

  flush();
  return nodes;
}

// Never throws, for any input: any malformed construct (unterminated
// frac/sqrt/group, dangling ^/_, a stray unmatched '}', depth cap
// exceeded) or any unexpected internal error collapses to
// {ok:false, nodes:[the whole source as one text node]}, so the widget can
// always fall back to showing the raw LaTeX. ok:true only when parsing
// consumed the entire input cleanly.
export function parseMath(src) {
  try {
    const state = { src, pos: 0 };
    const nodes = parseSequence(state, 0);
    if (state.pos !== src.length) throw new ParseError('unmatched }');
    return { ok: true, nodes };
  } catch {
    return { ok: false, nodes: [{ t: 'text', s: src }] };
  }
}
