// A suggested change of format in words, for its card.
import { t, pageLocale } from './phrases.js';
import { TEXT_COLORS, HIGHLIGHT_COLORS } from './palettes.js';
import { QUOTE, CODE, ORDERED, BULLET, TASK, isHeading } from './model.js';

const LINK_MAX = 60;

const ALIGN = { left: 'suggest.left', center: 'suggest.center', right: 'suggest.right', justify: 'suggest.justify' };
const DIRECTION = { ltr: 'suggest.ltr', rtl: 'suggest.rtl' };
const KINDS = new Map([
  [QUOTE, 'style.quote'], [CODE, 'style.code'], [BULLET, 'style.bullet'], [ORDERED, 'style.ordered'], [TASK, 'style.task'],
]);
// [on, off]
const MARKS = {
  bold: ['suggest.bold', 'suggest.boldOff'],
  italic: ['suggest.italic', 'suggest.italicOff'],
  underline: ['suggest.underline', 'suggest.underlineOff'],
  strike: ['suggest.strike', 'suggest.strikeOff'],
  sub: ['suggest.sub', 'suggest.subOff'],
  superscript: ['suggest.superscript', 'suggest.superscriptOff'],
  code: ['suggest.code', 'suggest.codeOff'],
};

// A name from a menu, in the middle of a sentence.
function inline(phrase) {
  try {
    return phrase.toLocaleLowerCase(pageLocale());
  } catch {
    return phrase.toLowerCase();
  }
}

function color(value, palette) {
  const known = palette.find(([v]) => v === value.toLowerCase());
  return known ? inline(t(known[1])) : value;
}

function kindName(kind) {
  if (isHeading(kind)) return inline(t('style.heading', kind));
  return inline(t(KINDS.get(kind) ?? 'style.normal'));
}

// `<width>:<alternative text>` of an image before and after.
function image(was, now) {
  const at = (value) => value.indexOf(':');
  const [width, alt] = [now.slice(0, at(now)), now.slice(at(now) + 1)];
  const out = [];
  if (width !== was.slice(0, at(was))) out.push(width ? t('suggest.imageWidth', Number(width)) : t('suggest.imageFull'));
  if (alt !== was.slice(at(was) + 1)) out.push(alt ? t('suggest.imageAlt', alt) : t('suggest.imageNoAlt'));
  return out.join(', ');
}

function words({ key, was, now, side }) {
  if (MARKS[key]) return t(MARKS[key][now ? 0 : 1]);
  switch (key) {
    case 'color':
      return now ? t('suggest.color', color(now, TEXT_COLORS)) : t('suggest.colorOff');
    case 'highlight':
      return now ? t('suggest.highlight', color(now, HIGHLIGHT_COLORS)) : t('suggest.highlightOff');
    case 'font':
      // Text from a web page names the fonts to fall back on too.
      return now ? t('suggest.font', now.split(',')[0].replace(/["']/g, '').trim()) : t('suggest.fontOff');
    case 'size':
      return now ? t('suggest.size', now.replace(/(pt|px)$/, ' $1')) : t('suggest.sizeOff');
    case 'link':
      return now ? t('suggest.link', now.length > LINK_MAX ? `${now.slice(0, LINK_MAX)}\u2026` : now) : t('suggest.linkOff');
    case 'kind':
      return kindName(Number(now));
    case 'align':
      return t(ALIGN[now ?? side ?? 'left']);
    case 'indent':
      return t(Number(now ?? 0) > Number(was ?? 0) ? 'suggest.indent' : 'suggest.outdent');
    case 'checked':
      return t(now === 'true' ? 'suggest.checked' : 'suggest.unchecked');
    case 'lang':
      return now ? t('suggest.lang', now) : t('suggest.langOff');
    case 'start':
      return Number(now) > 0 ? t('suggest.startAt', Number(now)) : t('suggest.continue');
    case 'lineheight':
      return now ? t('suggest.lineheight', Number(now)) : t('suggest.lineheightOff');
    case 'spacebefore':
      return Number(now) ? t('suggest.spacebefore', Number(now)) : t('suggest.spacebeforeOff');
    case 'spaceafter':
      return Number(now) ? t('suggest.spaceafter', Number(now)) : t('suggest.spaceafterOff');
    case 'dir':
      return t(DIRECTION[now] ?? 'suggest.autoDir');
    case 'image':
      return image(was, now);
    case 'headerrow':
      return t(now ? 'suggest.headerRow' : 'suggest.headerRowOff');
    default:
      return '';
  }
}

// What the changes in `formats` (see summarize in suggest.js) do, as in
// "Format: bold, text colour red".
export function describeFormats(formats) {
  // A block that stops being numbered, ticked or code loses that with its
  // kind.
  const kinds = formats.some((f) => f.key === 'kind');
  const own = formats.filter((f) => !kinds || !['start', 'checked', 'lang'].includes(f.key));
  return t('suggest.format', [...new Set(own.map(words))].join(', '));
}
