export function el(parent, tag, props = {}) {
  const node = Object.assign(document.createElement(tag), props);
  parent.append(node);
  return node;
}

// Names the button for what it does next, and waits until it is pressed.
export function pressed(button, name) {
  button.textContent = name;
  return new Promise((resolve) => button.addEventListener('click', resolve, { once: true }));
}

// Selects `words` in the text, unless the reader has selected something.
export function selectWords(ed, words) {
  const { anchor, head } = ed.view.getSelection();
  if (anchor !== head) return;
  for (const { text, pos } of ed.view.textBlocks(0, ed.editor.len())) {
    const at = text.indexOf(words);
    if (at < 0) continue;
    ed.view.setSelection(pos + at, pos + at + words.length);
    return;
  }
}
