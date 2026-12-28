// Following a link: to a page in a new tab, or to a place in the document (see
// anchors.js), and making a link to a heading.
import { anchorKey, newAnchor, placeIn } from '../anchors.js';
import { safeHref } from './format.js';
import { outlineIndexFor } from './outline-index.js';
import { t } from './phrases.js';

export const headingsOf = (view) => outlineIndexFor(view.editor).readNow().headings;

// The block that `href` leads to in this document as { start, end, level, text,
// names }, or null when it is gone. Undefined for any other link.
export function placeOf(view, href) {
  const name = placeIn(href);
  return name === null ? undefined : outlineIndexFor(view.editor).readNow().place(name);
}

// Puts the caret at the start of a block and the block at the top of what
// shows. A screen reader does not read where a caret was put.
export function goTo(view, { start, text }) {
  view.focus();
  view.setCaret(start);
  view.scrollToTop(start);
  view.announce(text ? t('place.at', text) : t('place.there'), { key: 'place' });
}

// Follows `href` and says whether it was a link that can be followed. A plugin
// with `placeGone(view)` tells of one whose heading is gone.
export function followLink(view, href) {
  const place = placeOf(view, href);
  if (place) goTo(view, place);
  else if (place === null) {
    if (!view._offer('placeGone')) view.announce(t('place.gone'), { key: 'place' });
  } else {
    const safe = safeHref(href);
    if (!safe) return false;
    view.doc.defaultView.open(safe, '_blank', 'noopener,noreferrer');
  }
  return true;
}

// The link to a heading of headingsOf(). One that has no name yet gets it
// outside of the undo history: undoing one link must not break another that
// somebody made to the same heading since.
export function linkTo(view, { start, names }) {
  if (names.length) return `#${names[0]}`;
  const name = newAnchor();
  view.applyUntracked((editor, ctx) => editor.setBlockAttr(start, start, anchorKey(name), '', ctx.author, ctx.now()), 'block');
  return `#${name}`;
}
