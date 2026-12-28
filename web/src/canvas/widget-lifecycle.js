// Widget mount/update/destroy/rebind planner. Pure and DOM-free — view.js's
// `_syncWidgets` calls this once per paint (only when a widget plugin is
// registered; see view.js's fast path) with the previous paint's mounted
// instances and the current paint's resolved claims (canvas/claims.js's
// `resolveClaims().starts`), and applies the returned plan against real DOM.
//
// Identity: a claim's `key` (`claimKey(name, docRev, firstIdx)`) is only
// valid within one doc revision — a structural edit changes every claim's
// key even when the same plugin still claims the same logical structure at
// the same firstIdx (see claims.js's header). Without rebinding, that would
// destroy-then-remount the island DOM focus sits inside on every structural
// edit, dropping focus and any in-progress interaction (e.g. a table cell
// being edited). Rebinding detects "the focused instance's key vanished, but
// a same-plugin claim reappeared nearby" and reuses the instance in place.
//
// mounted: Map<key, {firstIdx, name}> — the view's currently-mounted widget
//          records (extra fields like `inst`/`span` are ignored here).
// starts:  Map<absoluteIdx, {name, span, key, firstIdx}> — this paint's
//          claim starts, exactly `resolveClaims()`'s `starts` return.
// focusedKey: the mounted key whose instance currently holds DOM focus, or
//          null/undefined if focus isn't inside any island.
//
// Returns { mount: [claim], update: [{key, firstIdx}], destroy: [key],
//           rebind: [{fromKey, to: claim}] }.

// A rebind reunites the focused instance with "the same structure, shifted
// a little" (e.g. inserting a heading above shifts every later firstIdx by
// 1) — never with an unrelated same-named claim that happens to exist
// elsewhere in a large document, whose own (if any) mounted instance may
// carry unrelated internal state (scroll position, in-progress edits,
// column widths) that has no business landing on a different structure. 32
// is a deliberately generous but bounded neighborhood; a same-name claim
// farther than this is treated as a different structure — the focused
// instance is destroyed rather than transplanted onto it.
const REBIND_MAX_DISTANCE = 32;

export function planWidgetSync({ mounted, starts, focusedKey }) {
  const claims = [...starts.values()];
  const claimKeys = new Set(claims.map((c) => c.key));

  // At most one rebind per sync, by construction: there is only ever one
  // focused instance to consider, and it only needs rebinding when its own
  // key didn't survive this pass (otherwise it's an ordinary `update`).
  let rebindFromKey = null;
  let rebindClaimKey = null;
  const focused = focusedKey != null ? mounted.get(focusedKey) : null;
  if (focused && !claimKeys.has(focusedKey)) {
    let best = null;
    let bestDist = Infinity;
    for (const c of claims) {
      // A claim already mounted under its own key is a plain `update`
      // target, not free for the focused instance to move into.
      if (mounted.has(c.key)) continue;
      if (c.name !== focused.name) continue;
      const dist = Math.abs(c.firstIdx - focused.firstIdx);
      if (dist > REBIND_MAX_DISTANCE) continue;
      // Tie-break explicitly on firstIdx (earlier wins) — never left to
      // `starts`'s iteration order happening to favor one candidate.
      if (best === null || dist < bestDist || (dist === bestDist && c.firstIdx < best.firstIdx)) {
        best = c;
        bestDist = dist;
      }
    }
    if (best) {
      rebindClaimKey = best.key;
      rebindFromKey = focusedKey;
    }
  }

  const mount = [];
  const update = [];
  const rebind = [];
  for (const c of claims) {
    if (mounted.has(c.key)) {
      update.push({ key: c.key, firstIdx: c.firstIdx });
    } else if (c.key === rebindClaimKey) {
      rebind.push({ fromKey: rebindFromKey, to: c });
    } else {
      mount.push(c);
    }
  }

  // Every mounted key not claimed this pass is destroyed, except the
  // focused key when it was just consumed by a rebind above — a focused key
  // with no same-name claim within range at all (`rebindFromKey` stayed
  // null) IS destroyed here: its structure is gone, there's nothing to
  // rebind into.
  const destroy = [];
  for (const key of mounted.keys()) {
    if (claimKeys.has(key)) continue;
    if (key === rebindFromKey) continue;
    destroy.push(key);
  }

  return { mount, update, destroy, rebind };
}
