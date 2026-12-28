import { createEditor, setPageSetup } from '../../web/src/index.js';
import { offstage } from '../el.js';
import { html } from './full-document.js';

export async function start(here) {
  // HTML has no page setup, so an editor that nobody sees adds it. In the one
  // on the page it would be the first thing to undo.
  const aside = offstage();
  const draft = await createEditor({ parent: aside, doc: html });
  setPageSetup(draft.view, {
    paper: 'A4',
    margins: { top: 25, right: 22, bottom: 25, left: 22 },
    header: { left: '{title}' },
    footer: { center: 'Page {page} of {pages}' },
  });
  const doc = draft.getJSON();
  draft.destroy();
  aside.remove();

  const ed = await createEditor({
    parent: here,
    doc,
    label: 'Three days on the coast path',
    comments: true,
    suggestions: true,
    versions: true,
    wordCount: true,
  });
  return () => ed.destroy();
}
