// A message to the user that goes away by itself. Screen readers get it from
// the view's announce, which `say` leads to: an element that is hidden until it
// has something to tell is not one they listen to.
import { liftOverKeyboard, putOver } from './place.js';

const SHOWN_MS = 5000;

export class Toast {
  // `near` is an element of the editor, to show over what it is in.
  constructor(near, say) {
    this.near = near;
    this.say = say;
    const el = near.ownerDocument.createElement('div');
    el.className = 'tpw-toast';
    el.hidden = true;
    this.el = el;
    putOver(el, near);
  }

  show(message, ms = SHOWN_MS) {
    putOver(this.el, this.near);
    liftOverKeyboard(this.el);
    this.el.textContent = message;
    this.el.hidden = false;
    this.say(message);
    clearTimeout(this._timer);
    this._timer = setTimeout(() => (this.el.hidden = true), ms);
  }

  destroy() {
    clearTimeout(this._timer);
    this.el.remove();
  }
}
