// Rules a module brings along, for a document or a shadow tree. A page whose
// content security policy says where styles may come from (style-src without
// 'unsafe-inline') drops a <style> element that script made, without a word:
// the find bar then lies unstyled at the end of the page and no match is
// marked. A style sheet made as an object is not text in the page, so the
// policy has nothing against it. Where a browser has none of those, the
// element it is.

function canAdopt(home) {
  const Sheet = (home.ownerDocument ?? home).defaultView?.CSSStyleSheet;
  return typeof Sheet?.prototype.replaceSync === 'function' && 'adoptedStyleSheets' in home;
}

// One sheet in `home`, a document or a shadow root, whose text `set` gives.
export class Style {
  constructor(home) {
    this.home = home;
    this._sheet = null;
    this._el = null;
  }

  set(css) {
    const { home } = this;
    const doc = home.ownerDocument ?? home;
    if (canAdopt(home)) {
      if (!this._sheet) {
        // Made by the window it is for: a sheet of one document is refused
        // by another.
        this._sheet = new doc.defaultView.CSSStyleSheet();
        home.adoptedStyleSheets = [...home.adoptedStyleSheets, this._sheet];
      }
      this._sheet.replaceSync(css);
      return;
    }
    if (!this._el) {
      this._el = doc.createElement('style');
      (home === doc ? doc.head : home).append(this._el);
    }
    this._el.textContent = css;
  }

  remove() {
    if (this._sheet) this.home.adoptedStyleSheets = this.home.adoptedStyleSheets.filter((s) => s !== this._sheet);
    this._el?.remove();
    this._sheet = this._el = null;
  }
}

const once = new WeakMap(); // document -> ids of the rules it has

// `css` in `doc`, once however many ask under the same `id`.
export function ensureStyle(doc, id, css) {
  let ids = once.get(doc);
  if (!ids) once.set(doc, (ids = new Set()));
  if (ids.has(id)) return;
  ids.add(id);
  new Style(doc).set(css);
}
