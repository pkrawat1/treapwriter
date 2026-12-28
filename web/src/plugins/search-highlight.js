// Example plugin (spec §10.5): a toolbar search box decorates matches in
// currently-rendered lines only. Viewport-scoped, not a whole-doc index — matches
// this codebase's established stance (see main.js's per-author legend counts,
// view.js's selection/mark queries) that the frozen §5 API has no cheap way to
// scan a 10 MB document, so nothing here pretends to.

// Pure, DOM-free match-finder — independent of any view/editor state, so it's
// directly unit-testable and shared between per-line decoration and the toolbar's
// count badge (main.js sums this over view.getVisibleLines()).
export function findMatches(text, query) {
  if (!query) return [];
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  const out = [];
  let i = 0;
  while (i <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, i);
    if (idx === -1) break;
    out.push({ from: idx, to: idx + needle.length });
    i = idx + needle.length;
  }
  return out;
}

// Query state lives on the plugin instance; callers (main.js) mutate it via
// setQuery() and must call view.refresh() afterward to actually repaint — the
// plugin has no way to force a render itself (view owns the render loop).
export function searchHighlight() {
  let query = '';
  return {
    name: 'search-highlight',
    setQuery(q) {
      query = q ?? '';
    },
    getQuery() {
      return query;
    },
    decorate(_lineIndex, lineData) {
      if (!query) return [];
      return findMatches(lineData.text, query).map((m) => ({ from: m.from, to: m.to, cls: 'tpw-search-match' }));
    },
  };
}
