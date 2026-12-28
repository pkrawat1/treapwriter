import { attachExport, createEditor } from '../../web/src/index.js';
import { el } from '../el.js';

const sample = `
  <h1>Minutes, 4 March</h1>
  <p>Present: <b>Ana</b>, <b>Ben</b> and <b>Chris</b>. Excused: <i>Dora</i>.</p>
  <h2>The hall roof</h2>
  <p>Two firms have looked at it. Both would start in June.</p>
  <table>
    <tr><th>Firm</th><th>Price</th><th>Guarantee</th></tr>
    <tr><td>Marsh and Sons</td><td>8,400</td><td>10 years</td></tr>
    <tr><td>Hill Roofing</td><td>7,900</td><td>5 years</td></tr>
  </table>
  <h2>Decided</h2>
  <ol><li>Ben asks Marsh and Sons for a price without the gutters.</li><li>Ana writes to the members.</li></ol>
  <blockquote><p>The next meeting is on 1 April, at seven.</p></blockquote>`;

export async function start(here) {
  const controls = el(here, 'div', { className: 'controls' });
  const button = el(controls, 'button', { type: 'button', textContent: 'File' });
  const input = el(controls, 'input', { type: 'file', hidden: true });

  // attachExport brings what printing needs, so the editor leaves it out.
  const ed = await createEditor({
    parent: el(here, 'div', { className: 'editor' }),
    doc: sample,
    label: 'Minutes',
    versions: true, // keeps the text that an opened file replaces
    print: false,
  });
  const files = attachExport(() => ed.view, button, input);

  return {
    editor: ed.editor,
    destroy() {
      files.destroy();
      ed.destroy();
    },
  };
}
