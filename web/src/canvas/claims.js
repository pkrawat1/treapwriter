// Widget claim resolver: decides which visible block entries belong to a
// plugin-owned "island" (table, math, image, ...) instead of being painted as
// plain text. Pure and DOM-free — the view (Task 2) calls this once per paint
// and uses the result to skip layout/paint for claimed entries and to
// mount/update/destroy DOM islands. See docs/superpowers/specs/2026-07-31-
// demo-widget-plugins-design.md for the full design; this module implements
// its "Complete-structure windowing" + "first-plugin-wins" rules exactly.

// Claim identity: valid only within one doc revision, since entry indices
// shift under structural edits (spec: "Lifecycle & identity").
export function claimKey(name, docRev, firstIdx) {
  return `${name}:${docRev}:${firstIdx}`;
}

// Resolve widget claims over (at least) the visible entry range [first, last).
//
// editor:   backend exposing blocks(from, to) and blockCount() (§5 surface).
// plugins:  the view's plugin list, in registration order — only entries with
//           a `widgets` object participate; first plugin to return a claim
//           for a given start index wins. match() returns null to decline, or
//           {span, incomplete?} — `incomplete: true` meaning "span is a lower
//           bound, I hit the end of the window before my structure ended".
// matchCtx: opaque 3rd arg forwarded to match() (the view, at runtime).
// cap:      max span a single claim may grow to before being declined, AND
//           the max per-claim lookahead the resolver will fetch to find out
//           — once entries.length - i reaches cap, any true span <= cap
//           would already fit, so a plugin still not fitting at that point
//           necessarily exceeds cap and is declined without fetching
//           further. This bounds fetch work per claim to O(cap), never
//           O(document), even for a plugin whose match() never settles.
//
// Returns { windowFirst, entries, starts, covered }:
//   windowFirst: absolute entry index of entries[0] after backward extension
//   entries:     the fetched entry window (grows in place as claims extend it)
//   starts:      Map<absoluteIdx, {name, span, key, firstIdx}> — claim starts
//   covered:     Set<absoluteIdx> — every entry index inside any claim
export function resolveClaims({ editor, first, last, plugins, docRev, matchCtx = null, cap = 1024 }) {
  let entries = editor.blocks(first, last);
  let windowFirst = first;

  // Backward extension: a claim must see a structure's start, but the visible
  // range can begin mid-structure (scrolled into a tall table). Walk back to
  // an entry at depth 0 in 64-entry chunks. Bounded at 1024 prepended entries
  // — beyond that we give up and proceed; a claim that genuinely needs more
  // than this is declined by the forward cap anyway, so this never produces
  // an incomplete-but-accepted claim.
  let prepended = 0;
  while (windowFirst > 0 && entries.length > 0 && entries[0].depth > 0) {
    const lo = Math.max(0, windowFirst - 64);
    const prefix = editor.blocks(lo, windowFirst);
    entries = prefix.concat(entries);
    prepended += prefix.length;
    windowFirst = lo;
    if (prepended >= 1024) break;
  }

  const starts = new Map();
  const covered = new Set();
  let i = 0;
  while (i < entries.length) {
    const absIdx = windowFirst + i;
    if (covered.has(absIdx)) {
      i++;
      continue;
    }

    // First non-null {span: >=1} wins; a decline (null, or span < 1) just
    // falls through to the next plugin in registration order.
    let winner = null;
    let span = 0;
    let incomplete = false;
    for (const p of plugins) {
      if (!p.widgets || typeof p.widgets.match !== 'function') continue;
      const result = p.widgets.match(entries, i, matchCtx);
      if (result != null && result.span >= 1) {
        winner = p;
        span = result.span;
        incomplete = result.incomplete === true;
        break;
      }
    }
    if (!winner) {
      i++;
      continue;
    }

    // Forward extension: a structure's true span is only knowable from
    // complete entries (e.g. a table's end), so keep fetching 64-entry
    // chunks and re-running the SAME winning plugin's match until the span
    // fits. NOT gated on `span <= cap` (a plugin's own reported span) —
    // that let a plugin whose "not yet known" sentinel never settles cause
    // fetching all the way to the end of the document (O(document), the
    // exact cost this cap exists to prevent). Gated instead on our OWN
    // fetch progress, `entries.length - i < cap`: once the lookahead from
    // i reaches cap, any true span <= cap would already fit, so a plugin
    // still not fitting at that point necessarily exceeds cap and there is
    // no point fetching further — decline below. This bounds fetch work to
    // O(cap) regardless of how the plugin's sentinel behaves.
    //
    // `incomplete` is the second, equally necessary trigger. A plugin whose
    // structure ends at the window edge cannot report an over-long span to
    // ask for more — its measured span is exactly `entries.length - i`, which
    // FITS, so the fit test alone would accept a claim that stops halfway
    // through a table and leave the rest unclaimed (phantom caret stops
    // inside the island). `incomplete` lets it say "this number is a lower
    // bound" instead. Whether that staying true past the loop forces a
    // decline depends on WHY the loop stopped (see the decline check below):
    // when it's because the DOCUMENT ran out rather than the window, a
    // structure that reaches the last entry really does end there, and the
    // span it measured is exact.
    while (
      (i + span > entries.length || incomplete) &&
      entries.length - i < cap &&
      windowFirst + entries.length < editor.blockCount()
    ) {
      const from = windowFirst + entries.length;
      const to = from + 64;
      const chunk = editor.blocks(from, to);
      if (chunk.length === 0) break; // defensive: nothing left to fetch
      entries = entries.concat(chunk);
      const rematch = winner.widgets.match(entries, i, matchCtx);
      if (rematch == null || !(rematch.span >= 1)) {
        span = -1; // the plugin withdrew its claim on seeing more entries
        break;
      }
      span = rematch.span;
      incomplete = rematch.incomplete === true;
    }

    // Decline whenever the claim still doesn't fit in what's been fetched,
    // exceeds cap, or is STILL `incomplete` while the document has more to
    // give — checked unconditionally, not only as a side effect of the loop
    // above, so a claim that already exceeds cap (or is already incomplete)
    // without needing any extension is declined too.
    //
    // The `incomplete` clause is load-bearing on its own, not merely
    // belt-and-braces alongside `span > cap`: the extension loop above stops
    // as soon as `entries.length - i` reaches `cap`, and a plugin reporting
    // an honest lower bound (table-model.js's `incomplete: j >= entries.length`
    // — span is exactly what it's been given, never an oversized "need more"
    // sentinel) can have that span land EXACTLY on `cap` at that point —
    // `span > cap` is false (equal, not greater) and `i + span > entries.length`
    // is false too (span was set to exactly `entries.length - i`), so neither
    // existing check catches it. Left unguarded, that accepted a truncated
    // claim over a table whose real span exceeds `cap`, silently — the same
    // phantom-caret-stops failure mode `incomplete` exists to prevent, just
    // reached through the cap boundary instead of the window boundary
    // (regression test: web/test/claims.test.mjs, small custom cap).
    // `windowFirst + entries.length < editor.blockCount()` is what
    // distinguishes this from the doc-genuinely-ends-here case the comment
    // above the loop describes (test 17): there, the same `incomplete: true`
    // is correct and must NOT be declined, because there is no more document
    // to have possibly extended the span into.
    if (
      span < 1 ||
      span > cap ||
      i + span > entries.length ||
      (incomplete && windowFirst + entries.length < editor.blockCount())
    ) {
      i++;
      continue;
    }

    const firstIdx = absIdx;
    const key = claimKey(winner.name, docRev, firstIdx);
    starts.set(firstIdx, { name: winner.name, span, key, firstIdx });
    for (let k = 0; k < span; k++) covered.add(firstIdx + k);
    i += span;
  }

  return { windowFirst, entries, starts, covered };
}
