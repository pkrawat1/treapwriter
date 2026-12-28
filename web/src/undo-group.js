// Runs `fn` so every editor mutation it makes is one undo press. Guarded on
// the methods existing, like clipboard.js's applyIR, so a backend without
// grouping still applies everything, just one undo entry per call. The
// `finally` matters: a group left open would swallow every later edit into it.
export function withUndoGroup(editor, fn) {
  const canGroup = typeof editor.beginUndoGroup === 'function' && typeof editor.endUndoGroup === 'function';
  if (canGroup) editor.beginUndoGroup();
  try {
    return fn();
  } finally {
    if (canGroup) editor.endUndoGroup();
  }
}
