// What a page does with the copy a WsTransport `reset` event hands it: a bar
// that offers to restore or download it, and a guard on closing the page
// while there is work that only this page has.
import { t } from './phrases.js';

// The transport's own reasons. Any other is the server's, as it said it.
const REASONS = {
  'the server lost the history of this document': 'kept.lostHistory',
  'the server lost the latest changes to this document': 'kept.lostEnd',
};

function download(name, json) {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  // The browser reads the blob after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export class KeptCopies {
  // Bars go into `host`, in front of `before`. `restore(copy)` puts a copy
  // back into the editor and throws when it cannot. `restoreComments(copy)`
  // puts back the comments alone, for a document that has the text already.
  constructor({ host, before = null, fileName, restore, restoreComments = () => {} }) {
    Object.assign(this, { host, before, fileName, restore, restoreComments });
    this.copies = new Map(); // copy -> {bar, saved}
  }

  // `copy` is a reset event with a snapshot or `same`, and `comments`, the
  // threads of a CommentStore at that moment, if the page has one. Each with a
  // snapshot gets a bar of its own: a second reload must not push out the
  // first one's copy.
  add(copy) {
    if (!copy.snapshot) {
      if (copy.same && copy.comments?.threads.length) this.copies.set(copy, { bar: null, saved: false });
      return;
    }
    const bar = document.createElement('div');
    bar.className = 'tpw-kept-copy';
    bar.setAttribute('role', 'alert');
    const text = document.createElement('span');
    const said = [t('kept.replaced', REASONS[copy.reason] ? t(REASONS[copy.reason]) : copy.reason)];
    if (copy.lostChanges) said.push(t('kept.unsent', copy.lostChanges));
    text.textContent = [...said, t('kept.until')].join(' ');
    bar.appendChild(text);
    const entry = { bar, saved: false };
    const button = (label, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', fn);
      bar.appendChild(b);
    };
    button(t('kept.restore'), () => {
      try {
        this.restore(copy);
      } catch (err) {
        text.textContent = t('kept.notRestored', String(err?.message ?? err));
        return;
      }
      this._drop(copy);
    });
    button(t('kept.download'), () => {
      const { comments } = copy;
      const file = comments?.threads.length ? { ...copy.snapshot, comments } : copy.snapshot;
      download(this.fileName, JSON.stringify(file));
      entry.saved = true;
    });
    button(t('kept.dismiss'), () => this._drop(copy));
    this.copies.set(copy, entry);
    this.host.insertBefore(bar, this.before);
  }

  // A peer who restored the same text has made a copy pointless, but for the
  // comments that only this page has.
  settle(editor) {
    if (!this.copies.size) return;
    let now;
    try {
      now = JSON.stringify(editor.toJSON());
    } catch {
      return; // waiting for a peer's repair
    }
    for (const copy of [...this.copies.keys()]) {
      if (copy.snapshot && JSON.stringify(copy.snapshot) !== now) continue;
      this.restoreComments(copy);
      this._drop(copy);
    }
  }

  hasUnsaved() {
    return [...this.copies.values()].some((e) => !e.saved);
  }

  _drop(copy) {
    this.copies.get(copy)?.bar?.remove();
    this.copies.delete(copy);
  }
}

// Asks before the page closes while `wouldLose()` is true. The browser shows
// words of its own.
export function guardUnload(wouldLose) {
  window.addEventListener('beforeunload', (e) => {
    if (!wouldLose()) return;
    e.preventDefault();
    e.returnValue = true; // Chrome before 119
  });
}

// Puts back what `copy` has of comments and `store` lacks: its threads and
// replies, and then what its owner did to threads just before the reload.
export function restoreComments({ comments, lostComments = [] }, store, send) {
  for (const op of threadOps(comments)) if (store.lacks(op) && store.apply(op)) send(op);
  for (const op of lostComments) if ((op.op === 'resolve' || op.op === 'delete') && store.apply(op)) send(op);
}

// The ops that make up the threads of `comments`. Replies go one by one, as
// the server bounds an op's size.
export function* threadOps(comments) {
  for (const { replies, ...thread } of comments?.threads ?? []) {
    yield { op: 'add', thread };
    for (const reply of replies) yield { op: 'reply', id: thread.id, reply };
  }
}
