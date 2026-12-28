// The places that links lead to as Word has them: bookmarks around the text of
// a paragraph. Those of a table of contents have the names that Word gives them,
// which it makes again when it updates the table.
import { anchorKey, anchorsOf, contentsOf, eachBlock, headingsIn, linkedPlaces } from '../anchors.js';
import { breakOf } from '../clipboard-ir.js';

const BOOKMARK = /^[\p{L}_][\p{L}\p{N}_]{0,39}$/u;

export class Places {
  constructor(blocks) {
    const wanted = linkedPlaces(blocks);
    this.names = new Map(); // place to bookmark
    this.at = new Map(); // block to its bookmarks
    const used = new Set();
    const add = (block, name) => {
      used.add(name.toLowerCase());
      this.at.set(block, [...(this.at.get(block) ?? []), name]);
      return name;
    };
    let toc = false;
    for (const b of eachBlock(blocks)) {
      toc ||= breakOf(b) === 'toc';
      for (const name of anchorsOf(b.attrs)) {
        if (!wanted.has(name) || this.names.has(name)) continue;
        // The name it had in the file it came from. Word does not list one of
        // ours, which begins with an underscore, among those people made.
        const was = b.attrs[anchorKey(name)];
        const known = BOOKMARK.test(was) && !used.has(was.toLowerCase()) && !/^_Toc/i.test(was);
        this.names.set(name, add(b, known ? was : `_${name.replaceAll('-', '_')}`));
      }
    }
    this.headings = toc ? headingsIn(blocks).map(({ block, level, text }, i) => ({ level, text, id: add(block, `_Toc${100000001 + i}`) })) : [];
  }

  // The bookmark that a link to `place` leads to, or null when it is gone.
  bookmark(place) {
    return this.names.get(place) ?? null;
  }

  // The paragraph in `xml` for `block`, `nextId()` counting the marks.
  mark(block, xml, nextId) {
    const names = this.at.get(block);
    if (!names) return xml;
    const at = xml.startsWith('<w:p><w:pPr>') ? xml.indexOf('</w:pPr>') + 8 : 5;
    let [open, close] = ['', ''];
    for (const name of names) {
      const id = nextId();
      open += `<w:bookmarkStart w:id="${id}" w:name="${name}"/>`;
      close = `<w:bookmarkEnd w:id="${id}"/>${close}`;
    }
    return `${xml.slice(0, at)}${open}${xml.slice(at, -6)}${close}</w:p>`;
  }

  entries(block) {
    return contentsOf(block, this.headings);
  }
}

// Around the paragraphs of a table of contents, for the button above it that
// updates it.
export const tocControl = (xml) => '<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/><w:docPartUnique/></w:docPartObj></w:sdtPr>'
  + `<w:sdtContent>${xml}</w:sdtContent></w:sdt>`;
