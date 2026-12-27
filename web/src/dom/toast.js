// A message to the user that goes away by itself.
import { liftOverKeyboard, putOver } from './place.js';

const SHOWN_MS = 5000;

export class Toast {
  // `near` is an element of the editor, to show over what it is in.
  constructor(near) {
    this.near = near;
    const el = near.ownerDocument.createElement('div');
    el.className = 'wg-toast';
    // Screen readers tell what comes into an element that is there already.
    el.setAttribute('role', 'status');
    el.hidden = true;
    this.el = el;
    putOver(el, near);
  }

  show(message) {
    putOver(this.el, this.near);
    liftOverKeyboard(this.el);
    this.el.textContent = message;
    this.el.hidden = false;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => (this.el.hidden = true), SHOWN_MS);
  }

  destroy() {
    clearTimeout(this._timer);
    this.el.remove();
  }
}
