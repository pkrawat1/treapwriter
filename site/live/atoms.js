import { createEditor } from '../../web/src/index.js';

export async function start(parent) {
const poll = {
  match({ text, attrs }) {
    const found = /^poll: (.+\?)$/.exec(text);
    return found && { question: found[1], votes: Number(attrs['x-votes'] ?? 0) };
  },
  toDOM({ question, votes }, view) {
    const el = view.doc.createElement('span');
    const button = view.doc.createElement('button');
    button.type = 'button';
    button.textContent = `${question} (${votes})`;
    button.addEventListener('click', () => {
      const from = view.domToPos(el.parentNode, 0);
      view.command((ctx) => {
        ctx.editor.setBlockAttr(from, from, 'x-votes', String(votes + 1), ctx.author, ctx.now());
      }, 'block');
    });
    el.append(button);
    return el;
  },
};
const ed = await createEditor({ parent, doc: '<p>poll: Tea?</p>', atoms: { poll } });
  return ed;
}
