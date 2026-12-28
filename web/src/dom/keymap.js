// Key names for DOM view keymaps: 'Mod-Shift-x', 'Mod-Alt-1', 'Ctrl-m',
// 'Shift-Tab'. Mod is Cmd on a Mac and Ctrl elsewhere. Ctrl on its own only
// differs from Mod on a Mac; other systems read 'Ctrl-m' as 'Mod-m'.
import { MARK_BOLD, MARK_ITALIC, MARK_UNDERLINE } from '../canvas/layout.js';

export function isMac() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? navigator.userAgent ?? '');
}

// What these keys type on a US keyboard.
const SIGNS = { Comma: ',', Period: '.', BracketLeft: '[', BracketRight: ']', Backslash: '\\' };
const ORDER = ['Mod', 'Ctrl', 'Shift', 'Alt'];
const MODIFIER = /^(Mod|Ctrl|Shift|Alt)-(?=.)/;

function comboName(mods, key) {
  const k = key === 'Space' ? ' ' : key;
  return [...ORDER.filter((m) => mods.has(m)), k.length === 1 ? k.toLowerCase() : k].join('-');
}

// A binding's name with its modifiers in the order keyCombos writes them.
export function normalizeCombo(name, mac = isMac()) {
  const mods = new Set();
  let rest = name;
  for (let m = MODIFIER.exec(rest); m; m = MODIFIER.exec(rest)) {
    mods.add(m[1] === 'Ctrl' && !mac ? 'Mod' : m[1]);
    rest = rest.slice(m[0].length);
  }
  return comboName(mods, rest);
}

// Whether an input method has the key: Enter that takes the word it offers,
// Escape that lets go of it. Safari ends the composition before the keydown
// of that key, and only the 229 is left to tell.
export function imeKey(e) {
  return Boolean(e.isComposing) || e.keyCode === 229;
}

// How far Left or Right goes along a row of buttons, which starts at the right
// in a right-to-left page. 0 for any other key.
export function sideStep(e, row) {
  const by = { ArrowRight: 1, ArrowLeft: -1 }[e.key] ?? 0;
  return by && getComputedStyle(row).direction === 'rtl' ? -by : by;
}

// Whether Ctrl+Alt left a key what it types on its own, as it does where the
// layout has nothing on AltGr there: a letter of another script, or what the
// number row types in French or Czech. Anything else is a character the two
// keys type on Windows, where Ctrl+Alt is AltGr and not every browser says so.
function ownCharacter(key, digit) {
  if (/^[\p{L}\p{M}]+$/u.test(key) && !/[\p{Script=Latin}\p{Script=Common}]/u.test(key)) return true;
  return Boolean(digit) && (/^\p{Script=Latin}$/u.test(key) || '&"\'(-_!\u00a7+=/'.includes(key));
}

// The names a keydown answers to, best first: what the key types, and what
// is printed on it on a US keyboard. The second finds Mod-Shift-x on a
// Cyrillic layout and Mod-Alt-1 on a Mac, where Option changes the
// character. It is left out where the layout types Latin letters of its own:
// on Dvorak, Mod+C sits on the KeyI key and must not mean Mod+I. The keys of
// the brackets and the like type letters on Cyrillic and Hebrew layouts, and
// have their second name there, but not on a German one, where they type
// letters too and the brackets are elsewhere.
export function keyCombos(e, mac = isMac()) {
  const mods = new Set();
  if (mac ? e.metaKey : e.ctrlKey) mods.add('Mod');
  if (mac && e.ctrlKey) mods.add('Ctrl');
  if (e.shiftKey) mods.add('Shift');
  if (e.altKey) mods.add('Alt');
  const byKey = comboName(mods, e.key);
  // AltGr reports as Ctrl+Alt on Windows, and there it types a character.
  // Macs have no AltGr, but Firefox calls Option that.
  if (!mac && e.getModifierState?.('AltGraph')) return [byKey];
  const [, letter, digit] = /^(?:Key([A-Z])|Digit(\d))$/.exec(e.code ?? '') ?? [];
  const sign = /^\p{L}$/u.test(e.key) && !/\p{Script=Latin}/u.test(e.key) ? SIGNS[e.code] : undefined;
  if (sign) return [byKey, comboName(mods, sign)];
  const latin = e.key !== 'Dead' && e.key <= '\x7f';
  if (!digit && (!letter || latin)) return [byKey];
  const byCode = comboName(mods, digit ?? letter);
  if (byCode === byKey) return [byKey];
  if (!mac && e.ctrlKey && e.altKey && !ownCharacter(e.key, digit)) return [byKey];
  // Shift+8 types '*', '(' or '_' depending on the layout, and '(' is
  // Shift+9 on another, so with Shift the digit on the key comes first.
  return digit && e.shiftKey ? [byCode, byKey] : [byKey, byCode];
}

export const baseKeymap = {
  name: 'base-keymap',
  keymap: {
    'Mod-z': (view) => (view.undo(), true),
    'Mod-Shift-z': (view) => (view.redo(), true),
    'Mod-y': (view) => (view.redo(), true),
    'Mod-a': (view) => view.selectAll(),
  },
};

export const markKeymap = {
  name: 'formatting-keymap',
  keymap: {
    'Mod-b': (view) => view.toggleMark(MARK_BOLD),
    'Mod-i': (view) => view.toggleMark(MARK_ITALIC),
    'Mod-u': (view) => view.toggleMark(MARK_UNDERLINE),
  },
};

// Browsers have commands of their own on these, which would come back as a
// beforeinput and run even with the built-in binding left out.
export const NATIVE_COMMANDS = new Set(['Mod-b', 'Mod-i', 'Mod-u', 'Mod-z', 'Mod-Shift-z', 'Mod-y']);
