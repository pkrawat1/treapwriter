import { createEditor, insertText } from '../../web/src/index.js';

export async function start(here) {
  const ed = await createEditor({
    parent: here,
    doc: 'From here it follows ',
    label: 'Hooks',
    toolbar: false,
  });
// {{code}}
  return ed;
}
