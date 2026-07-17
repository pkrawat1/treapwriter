// Renderers for the two right-sidebar panels driven directly off the editor's
// query API: the change log (`editor.changeLog(max)`) and the deletions/tombstone
// track-changes list (`editor.deletions(from, to)`). Both are plain DOM builders
// (no framework) called after every refresh; neither owns any state itself.
import { authorName, authorColor, colorWithAlpha } from './colors.js';

function formatTime(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString(undefined, { hour12: false });
}

function authorChip(authorId) {
  const chip = document.createElement('span');
  chip.className = 'author-chip';
  const color = authorColor(authorId);
  if (color) {
    chip.style.background = colorWithAlpha(color, 0.85);
    chip.style.color = '#111';
  } else {
    chip.classList.add('author-chip-doc');
  }
  chip.textContent = authorName(authorId);
  return chip;
}

export function renderChangeLog(container, editor, max = 50) {
  container.innerHTML = '';
  const entries = editor.changeLog(max);
  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'panel-empty';
    empty.textContent = 'No changes yet.';
    container.appendChild(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'log-row';

    const head = document.createElement('div');
    head.className = 'log-row-head';
    head.appendChild(authorChip(entry.author));

    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = formatTime(entry.timeMs);
    head.appendChild(time);

    const kindChip = document.createElement('span');
    kindChip.className = 'mark-chip';
    kindChip.textContent = entry.kind === 'mark' || entry.kind === 'block' ? entry.kind : 'edit';
    head.appendChild(kindChip);

    if (entry.kind === 'mark') {
      head.appendChild(document.createTextNode(''));
    } else {
      const counts = document.createElement('span');
      counts.className = 'log-counts';
      if (entry.insLen) {
        const ins = document.createElement('span');
        ins.className = 'count-ins';
        ins.textContent = `+${entry.insLen}`;
        counts.appendChild(ins);
      }
      if (entry.delLen) {
        const del = document.createElement('span');
        del.className = 'count-del';
        del.textContent = `−${entry.delLen}`;
        counts.appendChild(del);
      }
      head.appendChild(counts);
    }
    row.appendChild(head);

    const meta = document.createElement('div');
    meta.className = 'log-meta';
    // Mark entries cover a range [from, to); edit/block entries anchor at `from`.
    // The length suffix only shows when the range is actually known — some entries
    // (e.g. block-kind ops, or marks logged without an explicit range) carry no
    // finite span, so guard against rendering "len NaN".
    const span = entry.to - entry.from;
    meta.textContent =
      entry.kind === 'mark' && Number.isFinite(span) ? `@${entry.from} len ${span}` : `@${entry.from}`;
    row.appendChild(meta);

    if (entry.preview) {
      const preview = document.createElement('div');
      preview.className = 'log-preview';
      preview.textContent = entry.preview;
      row.appendChild(preview);
    }

    frag.appendChild(row);
  }
  container.appendChild(frag);
}

export function renderDeletions(container, editor, from, to, max = 50) {
  container.innerHTML = '';
  const dels = editor.deletions(from, to).slice(-max).reverse();
  if (dels.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'panel-empty';
    empty.textContent = 'No deletions in view.';
    container.appendChild(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const d of dels) {
    const row = document.createElement('div');
    row.className = 'del-row';

    const head = document.createElement('div');
    head.className = 'log-row-head';
    head.appendChild(authorChip(d.author));
    const pos = document.createElement('span');
    pos.className = 'log-meta';
    pos.textContent = `@${d.pos}`;
    head.appendChild(pos);
    row.appendChild(head);

    const text = document.createElement('div');
    text.className = 'del-text';
    text.textContent = d.text.replace(/\n/g, '⏎').slice(0, 80);
    row.appendChild(text);

    frag.appendChild(row);
  }
  container.appendChild(frag);
}
