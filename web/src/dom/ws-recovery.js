// What a page does with the copy a WsTransport `reset` event hands it: a bar
// that offers to restore or download it, and a guard on closing the page
// while there is work that only this page has.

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
  // back into the editor and throws when it cannot.
  constructor({ host, before = null, fileName, restore }) {
    Object.assign(this, { host, before, fileName, restore });
    this.copies = new Map(); // copy -> {bar, saved}
  }

  // `copy` is a reset event with a snapshot, and `comments`, the threads
  // of a CommentStore at that moment, if the page has one. Each gets a bar
  // of its own: a second reload must not push out the first one's copy.
  add(copy) {
    const bar = document.createElement('div');
    bar.className = 'wg-kept-copy';
    bar.setAttribute('role', 'alert');
    const text = document.createElement('span');
    const unsent = copy.lostChanges ? ` ${copy.lostChanges} of your changes had not reached it.` : '';
    text.textContent = `Your document was replaced by the server's version (${copy.reason}).${unsent} Your copy from before is kept until you close the page.`;
    bar.appendChild(text);
    const entry = { bar, saved: false };
    const button = (label, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', fn);
      bar.appendChild(b);
    };
    button('Restore my copy', () => {
      try {
        this.restore(copy);
      } catch (err) {
        text.textContent = `Your copy could not be restored (${err?.message ?? err}). Download it to keep it.`;
        return;
      }
      this._drop(copy);
    });
    button('Download', () => {
      const { comments } = copy;
      const file = comments?.threads.length ? { ...copy.snapshot, comments } : copy.snapshot;
      download(this.fileName, JSON.stringify(file));
      entry.saved = true;
    });
    button('Dismiss', () => this._drop(copy));
    this.copies.set(copy, entry);
    this.host.insertBefore(bar, this.before);
  }

  // A peer who restored the same text has made a copy pointless.
  settle(editor) {
    if (!this.copies.size) return;
    let now;
    try {
      now = JSON.stringify(editor.toJSON());
    } catch {
      return; // waiting for a peer's repair
    }
    for (const copy of [...this.copies.keys()]) if (JSON.stringify(copy.snapshot) === now) this._drop(copy);
  }

  hasUnsaved() {
    return [...this.copies.values()].some((e) => !e.saved);
  }

  _drop(copy) {
    this.copies.get(copy)?.bar.remove();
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

// The ops that bring back the threads of `comments` the store of a reloaded
// document lacks. Replies go one by one, as the server bounds an op's size.
export function* threadOps(comments) {
  for (const { replies, ...thread } of comments?.threads ?? []) {
    yield { op: 'add', thread };
    for (const reply of replies) yield { op: 'reply', id: thread.id, reply };
  }
}
