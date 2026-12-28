// Image widget plugin (Task 10): claims a `![alt](src)` / `![alt](src =W)`
// PARAGRAPH as an island and renders a real `<img>` (Task 2's widgets
// contract) -- the same "claimed island -> real DOM" pattern
// table-widget.js/math-widget.js established for TABLE/`$$...$$`.
//
// Every position/parse computation a test can pin down lives in the exported
// pure functions below (parseImagePattern/serializeImagePattern/matchImage/
// commitImageWidth/safeImageSrc) -- no DOM/document access in any of them,
// so they're node-testable directly against the real mock editor
// (test/image-widget.test.mjs). The DOM shell (ImageIsland/imageWidget)
// below is deliberately thin around them and is browser-verified in Task 12,
// same split table-widget.js's/math-widget.js's own file headers describe.
import { textDelta } from './table-model.js';
import { blockContentStart } from '../view.js';
import { PARAGRAPH } from '../canvas/layout.js';
import { insertBlockLine } from '../toolbar-items.js';
import { createPointerDrag } from './pointer-drag.js';

// Entire-paragraph pattern (brief, verbatim): alt excludes ']' (so the alt
// group can never swallow the closing bracket), src excludes ')' and
// whitespace (so a bare space always starts the optional width suffix
// rather than becoming part of the URL -- "b c" in `![a](b c)` is what makes
// that case decline, not a separate check), width requires a LITERAL space
// before '=' (a width-less src containing '=', e.g. `![a](b=300)`, is valid
// and keeps '=300' as part of the src -- by design, not a gap: nothing in
// this file second-guesses the brief's own regex). Anchored at both ^ and $
// for the same reason MATH_RE is (math-widget.js's own doc comment):
// leading/trailing prose around the pattern must decline, not match a
// substring.
//
// Two people who set a width at once leave both, and the last one counts.
export const IMAGE_RE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+=(\d+))*\)$/;

// -> {alt, src, width?} | null. `width` is genuinely ABSENT (not
// `width: undefined`) when the pattern has no "=N" suffix -- callers
// (serializeImagePattern, commitImageWidth) and tests alike distinguish "no
// width" from "width 0" (a real, parseable value: `=0` yields width 0,
// clamped only by commitImageWidth's own minimum, never silently dropped
// here).
export function parseImagePattern(text) {
  const m = IMAGE_RE.exec(text);
  if (!m) return null;
  const [, alt, src, widthStr] = m;
  if (widthStr === undefined) return { alt, src };
  return { alt, src, width: Number(widthStr) };
}

// Width omitted whenever it isn't a finite number >= 1 (brief: "serialize
// requires width >= 1, omit otherwise") -- covers null/undefined/0/negative
// alike with one check, no special-casing per case. The >=1 threshold reads
// the RAW value (not a rounded one): a caller passing 0.9 gets an omitted
// width, not one rounded up to 1. `Math.round` only affects the DIGITS
// emitted once a width IS included -- IMAGE_RE's width group is `\d+`
// (integer digits only), so a fractional width must never leak into the
// serialized text (it would silently fail to round-trip back through
// parseImagePattern). commitImageWidth already rounds before ever calling
// this, but this stays correct for any caller, present or future.
export function serializeImagePattern({ alt, src, width }) {
  const hasWidth = typeof width === 'number' && Number.isFinite(width) && width >= 1;
  const suffix = hasWidth ? ` =${Math.round(width)}` : '';
  return `![${alt}](${src}${suffix})`;
}

// `{ from, to, insert }` that gives the image `text` another alt text or
// width, or null when nothing changes. A width is replaced whole: the changed
// digits alone, merged with a peer's, would make a number neither of them set.
export function imageDelta(text, change) {
  const image = parseImagePattern(text);
  if (!image) return null;
  const next = serializeImagePattern({ ...image, ...change });
  if (!('width' in change) || (change.alt ?? image.alt) !== image.alt) return textDelta(text, next);
  const width = (s) => s.search(/(?:\s+=\d+)*\)$/);
  const [from, insert] = [width(text), next.slice(width(next), -1)];
  return text.slice(from, -1) === insert ? null : { from, to: text.length - 1, insert };
}

// Task 2's claims.js contract: entries[i] must itself be the paragraph
// claimed (never a substring/partial match, per IMAGE_RE's anchoring), and
// only ever a PARAGRAPH -- a CODE block that happens to literally contain
// "![a](b)" (someone documenting the syntax) must never turn into a live
// image island. Mirrors matchMath's exact shape (math-widget.js).
export function matchImage(entries, i) {
  const entry = entries[i];
  if (!entry || entry.kind !== PARAGRAPH) return null;
  return parseImagePattern(entry.text) ? { span: 1 } : null;
}

// Commits a resize back into the document by rewriting the whole block text
// (brief: "rewrites whole block text via textDelta(oldText, serialize(...))"
// -- unlike commitCellInput/commitMathSource, which splice a substring, an
// image's resize changes the pattern's OWN width suffix, so the natural unit
// of "new text" is the whole re-serialized pattern; textDelta then still
// narrows that down to the minimal actual edit (usually just the digits --
// see test 6/7's derivations) rather than replacing the whole line.
//
// Width clamp lives here, not in serializeImagePattern (brief: "clamps to
// minimum 40 and rounds") -- serializeImagePattern's own >=1 omission rule
// is a general text-representation concern (never emit a non-positive or
// fractional width), while "40 is the minimum usable image size" is a
// resize-specific policy that only this call site owns.
//
// Base position: `blockContentStart` alone is always correct here, same
// reasoning as commitMathSource's own doc comment -- matchImage only ever
// claims a block whose text already matches IMAGE_RE, which requires at
// least '![]()' (5 literal characters), so the block is NEVER actually
// empty and blockContentStart's skip-forward loop always lands on real
// content, no emptyCellInsertPos-style second branch needed (task context:
// "image paragraphs are never empty when matched"). (blockContentStart's
// own ownership guard -- `blockAt(p + 1) === idx` -- would in any case keep
// it from ever overshooting into a LATER block, even for a genuinely empty
// one; this fact about matchImage's own claim just means that guard is
// never even exercised here.)
//
// view.refresh() always runs, unconditionally -- the same always-refresh
// discipline table-widget.js's review fix wave established (commitCellInput
// and commitMathSource's own doc comments) -- and view.notifyChange?.('edit')
// fires ADDITIONALLY when exposed, never a substitute for refresh().
export function commitImageWidth(view, entryIdxAbs, oldText, width) {
  const parsed = parseImagePattern(oldText);
  if (!parsed) return null; // defensive: oldText must already be a matching image pattern

  const clamped = Math.max(40, Math.round(width));
  const newText = serializeImagePattern({ alt: parsed.alt, src: parsed.src, width: clamped });

  const delta = textDelta(oldText, newText);
  if (delta === null) return null;

  const base = blockContentStart(view.editor, entryIdxAbs);
  view.editor.applyEdit(base + delta.from, base + delta.to, delta.insert, view.authorId(), Date.now(), -1);

  view.refresh();
  view.notifyChange?.('edit');

  return base + delta.from + delta.insert.length;
}

// Security gate (brief, non-negotiable): `src` is only ever assigned to
// `img.src` AFTER passing through this function -- never before, never via
// any other path. Pure and DOM-free on purpose: `new URL` alone (no
// `location`, no `document`) is all this needs, so it's callable identically
// from a node test (a fixture base) and from the widget (`location.href`) --
// the exact same code path is what's under test, not a re-implementation of
// it.
//
// Allowed: http:/https: (ordinary web images, including a relative `src`
// that resolves against an http(s) `baseHref` -- returned as the ORIGINAL
// `src`, not the resolved absolute URL, so a relative reference stays
// relative when actually assigned to `img.src` later) and data:image/* ONLY
// (a `data:` URI whose mime type starts with "image/" -- checked via
// `url.pathname`, which for a `data:` URL IS "mime[;params],payload" per the
// WHATWG URL model; verified directly against Node's own URL implementation,
// not assumed). Everything else -- `javascript:`, `data:text/html`, `data:`
// with no/other mime, an unparseable string, or a relative `src` against a
// non-special base like `javascript:`/`data:` (which `new URL` itself
// refuses to resolve against, throwing rather than silently inheriting a
// scheme) -- returns null. The caller (ImageIsland) treats null as "render
// the placeholder, never assign `img.src`".
export function safeImageSrc(src, baseHref) {
  let url;
  try {
    url = new URL(src, baseHref);
  } catch {
    return null;
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') return src;
  if (url.protocol === 'data:' && /^image\//i.test(url.pathname)) return src;
  return null;
}

// --- DOM shell (browser-only; no node coverage -- see file header) --------

// Toolbar sample (brief): a tiny inline SVG data URI, offline-safe, so
// "what does an image island look like" never depends on network access.
// A plain two-shape SVG (rect + circle) rather than the spec's illustrative
// example gradient -- a gradient needs a <defs>/<linearGradient> block that
// would roughly double the encoded length for no behavioral difference here
// (this is a placeholder sample image, not a demo of SVG gradients), and
// staying small keeps the whole encoded line comfortably under the brief's
// 500-char budget (measured ~270 chars -- test/image-widget.test.mjs pins
// the actual budget, not a hand count of this string). encodeURIComponent
// (not a hand-built escape) is what the brief's "URL-encode it" means, and
// it happens to leave no raw ')'/whitespace/']' in the output for THIS
// input, which is what keeps the result IMAGE_RE-matchable as one line.
const SAMPLE_IMAGE_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' width='320' height='180'>" +
  "<rect width='320' height='180' fill='#5b9dd9'/>" +
  "<circle cx='160' cy='90' r='50' fill='#fff'/></svg>";
// Exported (Task 12) so the demo seed (web/src/seed.js) can plant one real
// image paragraph reusing this exact sample, rather than duplicating it.
export const SAMPLE_IMAGE_LINE = `![sample](data:image/svg+xml,${encodeURIComponent(SAMPLE_IMAGE_SVG)})`;

// One mounted island. `el` is a `<figure>` (brief: "Island: `<figure>` with
// `<img src alt draggable=false>`") -- a semantic wrapper that naturally
// pairs with an optional `<figcaption>` child for the alt text, unlike
// MathIsland's plain `<div>` (math has no comparable native pairing). The
// placeholder div and resize handle are additional children of the same
// `el` rather than a separate wrapper, same "no extra wrapper" reasoning
// table-widget.js's own file header gives for its grips/strip -- `.tpw-
// editor-widgets > *` (style.css) already forces `position: absolute` on
// `el`, which is enough of a containing block for the handle positioned
// absolutely in turn.
//
// No `focusFirst()`: unlike a table cell or math's edit textarea, an image
// island has no keyboard-editable inner surface to enter -- the only
// interaction is a pointer-drag resize. Task 2's contract explicitly allows
// this ("islands without one are simply not enterable by keyboard"), so
// this is an intentional omission, not an oversight.
class ImageIsland {
  constructor(view) {
    this.view = view;
    this.el = document.createElement('figure');
    this.el.className = 'tpw-image-island';

    this.img = document.createElement('img');
    this.img.draggable = false;
    this.img.addEventListener('error', () => this._onImageError());
    this.el.appendChild(this.img);

    this._placeholder = document.createElement('div');
    this._placeholder.className = 'tpw-image-placeholder';
    this._placeholder.style.display = 'none';
    this.el.appendChild(this._placeholder);

    this._figcaption = null; // created lazily, only while alt is non-empty

    this._handle = document.createElement('div');
    this._handle.className = 'tpw-image-handle';
    this._handle.addEventListener('pointerdown', (e) => this._startDrag(e));
    this.el.appendChild(this._handle);

    this._firstIdx = null;
    this._lastText = ''; // last block text this instance actually rendered from
    this._alt = '';
    this._src = '';
    this._broken = false; // true once the CURRENT src has fired 'error'
    this._dragStartWidth = 0;
    this._dragStartStyle = '';
    this._liveWidth = 0;
    this._drag = createPointerDrag({
      onMove: (dx) => {
        this._liveWidth = Math.max(40, Math.round(this._dragStartWidth + dx));
        this.img.style.width = `${this._liveWidth}px`;
      },
      onEnd: () => commitImageWidth(this.view, this._firstIdx, this._lastText, this._liveWidth),
      // Nothing was committed, so the preview goes back to the width the
      // document still says.
      // update() skipped every paint during the drag, so a remote change to
      // this image would stay unrendered without a repaint.
      onCancel: () => {
        this.img.style.width = this._dragStartStyle;
        this.view.refresh?.();
      },
    });
  }

  // --- Task 2 instance contract -------------------------------------------

  update(data) {
    const { entries, firstIdx } = data;
    this._firstIdx = firstIdx;
    // Never clobber a live drag's preview width with a paint-driven
    // repaint -- same discipline as table-widget's focused-cell skip
    // (`if (td === document.activeElement) continue`) and math-widget's
    // edit-mode skip (`if (this._mode === 'edit') return`), just keyed off
    // this instance's own drag flag rather than DOM focus: a resize in
    // progress owns `img.style.width` directly (see _startDrag) until
    // pointerup commits it, and a repaint here -- this instance's own
    // eventual commit included, or an unrelated remote/collab edit -- must
    // never overwrite that live value out from under the user's hand.
    if (this._drag.active) return;
    const entry = entries[0];
    if (!entry) return; // defensive: our own claim always starts on a matching PARAGRAPH
    if (entry.text === this._lastText) return; // nothing changed since the last render -- O(1) skip
    this._renderFrom(entry.text);
  }

  destroy() {
    // Mid-drag destroy (this instance loses its claim, or a docRev-bump
    // rebuild replaces it with a fresh instance while the pointer is still
    // down): detach the document-level pointer listeners the same way a
    // natural pointerup would, as table-widget.js does for its column grips
    // (element-scoped listeners on `img`/`_handle` need no explicit
    // teardown here: `el.remove()` -- the view's own destroy path -- drops
    // the only remaining reference to them along with the subtree).
    // Deliberately detach-only, NEVER commit: `abort()` (unlike the drag's
    // onEnd) never calls commitImageWidth. A destroy reachable
    // mid-drag is, by construction, caused by an unrelated structural edit
    // bumping docRev (see update()'s own comment -- nothing THIS drag does
    // touches the document before release), which is exactly the case
    // where `_firstIdx` may already be stale; committing here risks
    // resolving blockContentStart against whatever block now occupies that
    // stale index instead of this island's own. Discarding an in-flight
    // resize on destroy matches table-widget.js's own choice for its
    // (also session-only, also not committed on destroy) column widths.
    this._drag.abort();
  }

  // --- rendering -------------------------------------------------------------

  _renderFrom(text) {
    this._lastText = text;
    const parsed = parseImagePattern(text);
    if (!parsed) {
      // Defensive: update() can still hand this instance one last paint's
      // text after an in-flight edit has already broken IMAGE_RE, in the
      // brief window before the claim actually drops (mirrors MathIsland's
      // own _renderStatic guard for the identical race).
      this._alt = '';
      this._src = '';
      this._setCaption(''); // drop a stale figcaption from the last successful render, if any
      this._showPlaceholder('', text);
      return;
    }
    this._alt = parsed.alt;
    this._src = parsed.src;
    this._broken = false;
    this.img.alt = parsed.alt;
    this._setCaption(parsed.alt);
    this.img.style.width = parsed.width >= 1 ? `${parsed.width}px` : '';
    this._loadImage(parsed.src);
  }

  _loadImage(src) {
    const safe = safeImageSrc(src, location.href);
    if (safe === null) {
      this._showPlaceholder(this._alt, src);
      return;
    }
    this._hidePlaceholder();
    this.img.src = safe; // the ONLY place `src` is ever assigned, always past the protocol gate
  }

  _onImageError() {
    if (this._broken) return; // already showing the placeholder for this src
    this._broken = true;
    this._showPlaceholder(this._alt, this._src);
  }

  _setCaption(alt) {
    if (alt) {
      if (!this._figcaption) {
        this._figcaption = document.createElement('figcaption');
        this._figcaption.className = 'tpw-image-caption';
        this.el.appendChild(this._figcaption);
      }
      this._figcaption.textContent = alt;
    } else if (this._figcaption) {
      this._figcaption.remove();
      this._figcaption = null;
    }
  }

  // textContent only, never innerHTML -- alt/src are user-authored document
  // text and must never be interpreted as markup.
  _showPlaceholder(alt, src) {
    this.img.style.display = 'none';
    this._placeholder.textContent = alt ? `${alt} (${src})` : src;
    this._placeholder.style.display = 'flex';
  }

  _hidePlaceholder() {
    this._placeholder.style.display = 'none';
    this.img.style.display = '';
  }

  // --- corner resize handle --------------------------------------------------

  _startDrag(e) {
    // The drag fields are set only after start() accepts: a refused second
    // pointer must not move the running drag's origin, and a same-pointer
    // restart reverts the stale drag (onCancel) with its own start style.
    if (!this._drag.start(e, this._handle)) return;
    this._dragStartWidth = this.img.getBoundingClientRect().width || this.img.naturalWidth || 160;
    this._dragStartStyle = this.img.style.width;
    this._liveWidth = this._dragStartWidth;
  }
}

// Plugin factory (Task 2 contract). `toolbarItems` is declarative metadata
// on the plugin object, same as table-widget.js's/math-widget.js's own --
// nothing in view.js consumes it yet; page wiring builds its own toolbar
// buttons by hand (Task 12).
export function imageWidget() {
  return {
    name: 'image-widget',
    widgets: {
      match: matchImage,
      create(view) {
        return new ImageIsland(view);
      },
    },
    toolbarItems: [
      {
        id: 'insert-image',
        label: '🖼 Image',
        title: 'Insert a sample image at the caret',
        // insertBlockLine (Task 12) derives the correct leading/trailing
        // separators from what's already adjacent to the caret -- same
        // fix as math-widget.js's own toolbar item, applied uniformly (see
        // insertBlockLine's own doc comment for the full derivation).
        run(view) {
          insertBlockLine(view, SAMPLE_IMAGE_LINE);
        },
      },
    ],
  };
}
