// The direction a block reads in: its dir attribute, else that of the first
// letter of its text, as dir="auto" decides it.
import { isRTLText } from './bidi.js';

export function directionOf(attrs, text = '') {
  const dir = attrs?.dir;
  if (dir === 'rtl' || dir === 'ltr') return dir;
  return isRTLText(text) ? 'rtl' : 'ltr';
}

// The direction the text itself has, null when it has no letter to give it
// one: an empty line, a number, a dash.
export function ownDirection(text = '') {
  if (isRTLText(text)) return 'rtl';
  return /\p{L}/u.test(text) ? 'ltr' : null;
}
