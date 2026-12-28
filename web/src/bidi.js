// Pure (DOM-free) helpers for RTL-aware caret/hit-test math — split out of
// view.js so the boundary math (bisection over per-character measured widths)
// is unit-testable without a DOM/canvas. view.js supplies the real
// `measureWidth` (canvas measureText); tests can supply a fake one.
//
// Scope note: this handles a single line whose *dominant* direction is
// uniform RTL (Arabic/Hebrew) — it mirrors the existing LTR prefix-width
// bisection rather than implementing full UAX#9 bidi run reordering, which is
// explicitly out of scope for L7 (only "RTL caret/hit-test using per-char
// measure" is required, not mixed bidi shaping).

import { snapOffSurrogate } from './utf16.js';

// Range union covering Hebrew, Arabic, Arabic Supplement/Presentation Forms —
// enough to detect "this line is RTL" without a full bidi-class table.
const RTL_RANGE = /[֑-߿יִ-﷽ﹰ-ﻼ]/;

export const hasRTLText = (text) => RTL_RANGE.test(text);

// Direction is decided by the first strong (RTL or Latin/other-letter) char in
// the line, matching the same "first strong char wins" rule browsers use for
// unicode-bidi: plaintext — good enough for a demo editor's single-line runs.
export function isRTLText(text) {
  for (const ch of text) {
    if (RTL_RANGE.test(ch)) return true;
    if (/[A-Za-z\p{L}]/u.test(ch)) return false;
  }
  return false;
}

// Visual x-offset of `col` within `text`, honoring `rtl`. LTR: the ordinary
// prefix-width. RTL: mirrored — column 0 sits at the line's right edge, so its
// visual x is the *remaining* width after the prefix, not the prefix itself.
export function xFromColumn(text, col, measureWidth, rtl) {
  const prefix = measureWidth(text.slice(0, col));
  if (!rtl) return prefix;
  const total = measureWidth(text);
  return total - prefix;
}

// Inverse of xFromColumn: which column does visual x land closest to (rounding
// toward the nearer character boundary, then snapped off a surrogate half).
// LTR: unchanged bisection over prefix widths <= x. RTL: mirror x into the
// same "prefix width" space (total - x) before running the identical
// bisection, since the physical layout is mirrored but per-character widths
// are still measured in logical (canvas) order.
export function columnFromX(text, x, measureWidth, rtl) {
  const total = measureWidth(text);
  const target = rtl ? total - x : x;
  if (target <= 0) return 0;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const w = measureWidth(text.slice(0, mid));
    if (w <= target) lo = mid;
    else hi = mid - 1;
  }
  return snapOffSurrogate(text, lo);
}
