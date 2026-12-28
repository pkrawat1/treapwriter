// Pure (DOM-free) IME composition state machine, split out of view.js so the
// "suppress every input event mid-composition, commit once at the end"
// buffering logic is unit-testable — jsdom/node can't dispatch real
// `CompositionEvent`s with OS-level IME semantics, but the state transitions
// themselves don't need a DOM at all.
export class CompositionTracker {
  constructor() {
    this.active = false;
  }

  start() {
    this.active = true;
  }

  // Call on the textarea's `input` event. Returns the text to commit, or null
  // if it should be dropped (composing — an intermediate candidate, not a
  // finished character; committing these one by one is what garbles/duplicates
  // CJK/IME text).
  input(text) {
    if (this.active) return null;
    return text || null;
  }

  // Call on `compositionend`. Ends composition and returns the single final
  // composed string to commit (or null if the composition produced nothing,
  // e.g. it was cancelled).
  end(data) {
    this.active = false;
    return data || null;
  }
}
