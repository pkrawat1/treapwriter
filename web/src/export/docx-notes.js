// Footnotes and endnotes in a .docx that is written: each kind is a part of its
// own, with its own relationships, and a reference in the text names one by its
// number in there. Word wants the lines above the notes in it too.
import { mapRefs, markOf, splitNotes } from '../notes.js';

const KINDS = [['footnote', 'Footnote'], ['endnote', 'Endnote']];
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const NOTE_RELS = Object.fromEntries(KINDS.map(([kind]) => [`${kind}s`, `${REL}/${kind}s`]));

const LINE = '<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>';

const styleOf = ({ endnote }) => (endnote ? 'Endnote' : 'Footnote');

// `blocks` as { text, notes }: the runs of `text` that are references have a
// `note`, { n, endnote, mark }, and `notes` are { n, endnote, mark, blocks }.
// Word has no two references to one note, so the second gets a copy of it.
export function numberNotes(blocks) {
  const { body, notes } = splitNotes(blocks);
  const byId = new Map(notes.map((note) => [note.id, note]));
  const out = [];
  const count = [0, 0];
  const text = mapRefs(body, (run, id) => {
    const { endnote, blocks: own } = byId.get(id);
    const { link, 'was-link': was, ...attrs } = run.attrs;
    const note = { n: ++count[Number(endnote)], endnote, mark: markOf(attrs) };
    out.push({ ...note, blocks: withoutOwn(own, attrs.ins) });
    return [{ ...run, attrs, note }];
  });
  return { text, notes: out };
}

// The paragraphs of a note come with its reference, which says that they are
// suggested. Word tracks no last paragraph of a note.
function withoutOwn(blocks, value) {
  if (!value || !blocks.every((b) => b.sug?.ins === value)) return blocks;
  return blocks.map(({ sug: { ins, ...sug }, ...b }) => ({ ...b, sug }));
}

export const noteStyle = (note) => `${styleOf(note)}Reference`;

// The run in the text for `note`, with the properties `rPr`.
export function referenceXml(note, rPr, escape) {
  const kind = styleOf(note).toLowerCase();
  const own = note.mark ? `<w:t>${escape(note.mark)}</w:t>` : '';
  return `<w:r><w:rPr>${rPr}</w:rPr><w:${kind}Reference${own && ' w:customMarkFollows="1"'} w:id="${note.n}"/>${own}</w:r>`;
}

// The parts for `notes` as [name, xml, relationships], `write(blocks, style)`
// giving the paragraphs of one, `part(fn)` what `fn` makes with relationships of
// its own.
export function noteParts(notes, { write, part, escape, open }) {
  return KINDS.flatMap(([kind, Name], i) => {
    const some = notes.filter((n) => Number(n.endnote) === i);
    if (!some.length) return [];
    const [xml, rels] = part(() => some.map((note) => {
      const number = `<w:r><w:rPr><w:rStyle w:val="${Name}Reference"/></w:rPr>${note.mark ? `<w:t>${escape(note.mark)}</w:t>` : `<w:${kind}Ref/>`}</w:r><w:r><w:t xml:space="preserve"> </w:t></w:r>`;
      return `<w:${kind} w:id="${note.n}">${withNumber(write(note.blocks, `${Name}Text`), number, `${Name}Text`)}</w:${kind}>`;
    }).join(''));
    const line = (type, id, name) => `<w:${kind} w:type="${type}" w:id="${id}"><w:p>${LINE}<w:r><w:${name}/></w:r></w:p></w:${kind}>`;
    return [[`${kind}s`, `${open(`${kind}s`)}${line('separator', -1, 'separator')}${line('continuationSeparator', 0, 'continuationSeparator')}${xml}</w:${kind}s>`, rels]];
  });
}

// `xml`, the paragraphs of a note, with the number at the start of the first.
function withNumber(xml, number, style) {
  if (!/^<w:p[>/]/.test(xml)) return `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr>${number}</w:p>${xml}`;
  let at = '<w:p>'.length;
  if (xml.startsWith('<w:pPr>', at)) {
    // The properties can hold those from before a change of them.
    const was = xml.indexOf('<w:pPrChange');
    const end = xml.indexOf('</w:pPr>');
    at = (was >= 0 && was < end ? xml.indexOf('</w:pPr>', end + 1) : end) + '</w:pPr>'.length;
  }
  return xml.slice(0, at) + number + xml.slice(at);
}

// What w:settings says of the notes there are.
export const noteSettings = (parts) => parts.map(([name]) => {
  const kind = name.slice(0, -1);
  return `<w:${kind}Pr><w:${kind} w:id="-1"/><w:${kind} w:id="0"/></w:${kind}Pr>`;
}).join('');

export const NOTE_STYLES = KINDS.map(([kind, Name]) => (
  `<w:style w:type="paragraph" w:styleId="${Name}Text"><w:name w:val="${kind} text"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>`
  + `<w:style w:type="character" w:styleId="${Name}Reference"><w:name w:val="${kind} reference"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>`
)).join('');
