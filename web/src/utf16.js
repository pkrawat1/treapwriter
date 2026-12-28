// Shared UTF-16 code-unit boundary helpers.
//
// All positions in the treapwriter JS API (spec §5) are UTF-16 code units — the same
// unit JS strings are already indexed in. The only thing we must guard against is
// landing *inside* a surrogate pair (astral characters, e.g. most emoji), which would
// split one visual character into two invalid halves.

export function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Previous boundary before `pos` in `text`, stepping 2 units over a surrogate pair.
export function prevBoundary(text, pos) {
  if (pos <= 0) return 0;
  const code = text.charCodeAt(pos - 1);
  if (isLowSurrogate(code) && pos - 2 >= 0 && isHighSurrogate(text.charCodeAt(pos - 2))) {
    return pos - 2;
  }
  return pos - 1;
}

// Next boundary after `pos` in `text`, stepping 2 units over a surrogate pair.
export function nextBoundary(text, pos) {
  if (pos >= text.length) return text.length;
  const code = text.charCodeAt(pos);
  if (isHighSurrogate(code) && pos + 1 < text.length && isLowSurrogate(text.charCodeAt(pos + 1))) {
    return pos + 2;
  }
  return pos + 1;
}

// If `pos` sits between a surrogate pair's two halves, snap back to the pair's start.
export function snapOffSurrogate(text, pos) {
  if (pos > 0 && pos < text.length && isLowSurrogate(text.charCodeAt(pos))) {
    return pos - 1;
  }
  return pos;
}
