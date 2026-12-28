import { createEditor, CommentStore } from '../../web/src/index.js';

const people = {
  1: { name: 'You', color: '#1d6f5f' },
  2: { name: 'Ana', color: '#b4540a' },
  3: { name: 'Ben', color: '#1d5fb8' },
};

export async function start(here) {
  // A document as getJSON() gave it, with its comments beside it.
  const saved = await (await fetch(new URL('./review.json', import.meta.url))).json();
  const comments = new CommentStore();
  comments.load(saved.comments);

  const ed = await createEditor({
    parent: here,
    doc: saved.doc,
    label: 'Notice',
    comments: { store: comments, user: { id: '1', name: 'You' } },
    suggestions: { authors: { name: (id) => people[id]?.name, color: (id) => people[id]?.color } },
  });
  return () => ed.destroy();
}
