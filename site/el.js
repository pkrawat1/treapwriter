export function el(parent, tag, props = {}) {
  const node = Object.assign(document.createElement(tag), props);
  parent.append(node);
  return node;
}

// A place for an editor that nobody sees. It is in the window, because a
// command brings its caret into view, and from outside the document that
// would scroll the page.
export const offstage = () => el(document.body, 'div', { className: 'offstage' });
