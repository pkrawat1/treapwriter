# L7 manual QA checklist — IME, ARIA, RTL

Scope: `docs/superpowers/plans/2026-07-17-road-to-100.md`'s L7 lane
("composition-range handling in view, ARIA roles + live region, RTL
caret/hit-test using per-char measure"). This checklist covers what automated
tests and browser-automation clicks in Claude_Browser *cannot* exercise —
real OS-level IME candidate windows and assistive-tech screen readers — so
the lane's "manual checklist" acceptance criterion is met honestly rather
than skipped.

Automated coverage already in place (see `web/test/composition.test.mjs`,
`web/test/bidi.test.mjs`): the composition buffering state machine and the
RTL hit-test/caret bisection math are unit-tested pure functions. Browser
automation confirmed, on the live demo: no ARIA attributes are missing,
Hebrew text round-trips through typing without corruption, and click-to-caret
lands on the expected character for a pure-RTL line (see session notes / PR
for the exact before/after pixel measurements). What's below is what still
needs a human.

## IME composition (real OS IME, not synthetic events)

- [ ] On macOS, switch to a Japanese (Hiragana) or Chinese (Pinyin) input
      source. Type a word through the full compose cycle (candidate window
      open, arrow through candidates, commit with Enter/Space). Confirm the
      committed text appears exactly once, un-garbled, un-duplicated.
- [ ] Cancel a composition mid-way (Escape while the candidate window is
      open). Confirm nothing was inserted and the caret didn't move.
- [ ] Compose a word, then immediately press Backspace right after
      committing. Confirm it deletes the just-composed character(s), not a
      stale offset from an intermediate composition state.
- [ ] Repeat the above on Windows with an IME (e.g. Microsoft Pinyin) and on
      a mobile on-screen keyboard with predictive text/autocomplete, if
      available — those fire composition events with different timing than
      desktop IMEs.
- [ ] Compose text, then immediately click elsewhere in the document (mouse,
      not keyboard) before the composition would naturally end. Confirm no
      partial/garbled text lands from an interrupted composition.

## ARIA / screen reader

- [ ] With VoiceOver (macOS) or NVDA (Windows) running, tab to the editor.
      Confirm it's announced as an editable multi-line text field (role
      "textbox", multiline).
- [ ] Type a few characters with the screen reader active. Confirm the
      screen reader announces typed characters/words the way it does for a
      native `<textarea>` — this project's editor is a custom-rendered,
      non-contenteditable view, so this is the biggest gap a role/aria-label
      alone can't fully close; if it's unusably silent or wrong, that's a
      real limitation worth flagging in a follow-up, not a regression from
      this pass.
- [ ] Trigger a document edit from a different simulated author (e.g. the
      "Typing monkey" bot, or the collab demo's other pane) and confirm the
      change-log panel's `aria-live="polite"` region causes VoiceOver/NVDA to
      announce the new entry without moving focus away from the editor.
- [ ] Check color-contrast / focus-visible indication when the editor has
      keyboard focus (the toolbar buttons and the hidden `<textarea>` itself)
      — not part of this lane's spec line but worth a glance while a screen
      reader is already running.

## RTL — spot-check beyond the automated pure-RTL case

- [ ] Load or paste a longer pure-RTL paragraph (Hebrew or Arabic, several
      lines) and confirm Home/End, arrow-key navigation, and click-to-place
      all land on the character a human would expect, not just the single
      short line covered by the automated browser check.
- [ ] Try a mixed-direction line (Hebrew/Arabic interleaved with Latin words
      or numbers). This is a known, documented gap — full bidi run
      reordering (UAX#9) is out of scope for L7 — confirm it degrades
      gracefully (readable, not literally reversed or overlapping) rather
      than crashing or making the line unclickable.
- [ ] Selection drag across an RTL line: confirm the highlighted rectangle
      visually covers the dragged characters, not the mirrored complement.
