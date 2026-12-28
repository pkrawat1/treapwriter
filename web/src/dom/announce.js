// What is told to someone who does not see the page change, through one polite
// live region for the whole editor. It lies beside the text, not in it, so it
// is in the same shadow root or dialog and no part of the document. It is there
// from the start: a region that comes with its first message is often not read.
const KEPT_MS = 5000;

export class Announcer {
  constructor(root) {
    this.root = root;
    const el = root.ownerDocument.createElement('div');
    el.className = 'tpw-announce';
    el.setAttribute('role', 'status');
    // Each message is an element of its own, so the same one twice is read
    // twice, and one that comes soon after another does not repeat it.
    el.setAttribute('aria-atomic', 'false');
    // Here and not in the stylesheet, which a host may not have loaded: this
    // must never show.
    Object.assign(el.style, {
      position: 'absolute', top: '0', left: '0', width: '1px', height: '1px', margin: '0', padding: '0', border: '0',
      overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap', userSelect: 'none', pointerEvents: 'none',
    });
    this.el = el;
    this._waiting = new Map();
    this._timers = new Set();
    this._place();
  }

  _place() {
    if (this.root.parentNode && this.el.parentNode !== this.root.parentNode) this.root.after(this.el);
  }

  // `wait` ms go by first, in which another message with the same `key` takes
  // the place of this one, so a key held down is told of once. An empty message
  // only takes back the one that waits.
  say(message, { key = message, wait = 100 } = {}) {
    clearTimeout(this._waiting.get(key));
    this._waiting.delete(key);
    if (!message) return;
    this._place();
    this._waiting.set(key, setTimeout(() => {
      this._waiting.delete(key);
      const line = this.el.ownerDocument.createElement('div');
      line.textContent = message;
      this.el.append(line);
      // Else it would be found by who reads on past the end of the text.
      const timer = setTimeout(() => {
        this._timers.delete(timer);
        line.remove();
      }, KEPT_MS);
      this._timers.add(timer);
    }, wait));
  }

  destroy() {
    for (const timer of [...this._waiting.values(), ...this._timers]) clearTimeout(timer);
    this.el.remove();
  }
}
