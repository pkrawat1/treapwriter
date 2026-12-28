// Never run: types.test.mjs compiles it to check index.d.ts from a host's side.
import {
  attachExport, createEditor, codeHighlight, insertText, loadCore, setPhrases, htmlToIR, irToHtml, documentIR, importIR,
  type AtomType, type Editor, type IRBlock, type Plugin, type Snapshot, type Transaction, type VersionStore,
} from '../index.js';

// wasm-bindgen's classes name this symbol, which TypeScript knows from 5.2.
declare global {
  interface SymbolConstructor {
    readonly dispose: unique symbol;
  }
}

const embed: AtomType<{ url: string }> = {
  match: ({ text }) => (text.startsWith('embed:') ? { url: text.slice(6) } : null),
  toDOM(atom, view) {
    const el = view.doc.createElement('iframe');
    el.src = atom.url;
    el.title = atom.type;
    return el;
  },
};

const store: VersionStore = {
  list: () => [{ id: 1, time: Date.now(), name: 'First', kind: 'named', people: [{ id: 3, name: 'Ann' }], hash: 'x' }],
  load: async () => '{}',
  save: async ({ content, time }) => content.length + time,
  rename: () => {},
};

const mentions: Plugin = {
  name: 'mentions',
  keymap: { 'Mod-Alt-m': (view) => view.command((ctx, from, to) => insertText(ctx, from, to, '@')), 'Alt-Enter': (view, event) => event.repeat },
  inputRules: [{ regex: /->$/, apply: (view, m, from, to) => view.command((ctx) => insertText(ctx, from, to, '→')) }],
  highlights: { mention: 'color: teal' },
  handlePaste(view, event, ir) {
    const had = 'clipboardData' in event ? event.clipboardData?.types.length : 'dataTransfer' in event ? event.dataTransfer?.types.length : Number(event.shiftKey);
    return !had && !ir.length;
  },
  decorate: (view, { from, to }) => view.textBlocks(from, to).map((b) => ({ from: b.pos, to: b.pos + b.text.length, name: 'mention' })),
};

export async function start(parent: HTMLElement, saved: Snapshot): Promise<Editor> {
  setPhrases({ 'toolbar.undo': 'Annuler', 'find.count': (i: number, n: number) => `${i} / ${n}` });
  let range: ArrayLike<number> = [7, 12];
  let seq = 0;
  const ed = await createEditor({
    parent,
    doc: saved,
    author: 3,
    plugins: [codeHighlight(), mentions],
    atoms: { embed },
    keymap: { 'Mod-s': () => true },
    comments: { user: { id: 'u1', name: 'Ann' } },
    versions: { store, times: { pause: 30000 } },
    onTransaction(tr: Transaction) {
      if (tr.remote || tr.changes === null) return;
      const inserted: number = tr.changes.reduce((n, c) => n + c.insLen - c.delLen, 0);
      console.log(tr.kind, inserted);
      range = ed.view.mapPositions(range, seq) ?? [];
      seq = tr.seq;
    },
  });
  const stop = ed.on('selectionChange', (sel) => console.log(sel.anchor, sel.head));
  stop();
  ed.setJSON(ed.getJSON());
  ed.setHTML(ed.getHTML());
  const first = ed.editor.blocks(0, 1)[0];
  const kind: number = first.kind;
  const owner: string | undefined = first.attrs['x-owner'];
  const ir: IRBlock[] = [...htmlToIR('<p>x</p>'), { kind, inlines: [{ text: owner ?? '', marks: 1, attrs: { 'x-mention': 'u1' } }] }];
  console.log(irToHtml(ir), irToHtml(documentIR(ed.view.index)));
  importIR(ed.view, ir, { replace: true });
  const files = attachExport(() => ed.view, document.createElement('button'), document.createElement('input'));
  const opened: boolean = await files.importFile(new File(['# Notes'], 'notes.md'), { replace: false });
  console.log(opened);
  const { TpwServer } = await loadCore();
  console.log(new TpwServer());
  ed.ui.find?.open({ replace: true });
  if (await ed.ui.versions?.show(1)) {
    await ed.ui.versions?.compare('before');
    ed.ui.versions?.step(-1);
    if (!(await ed.ui.versions?.restore())) ed.ui.versions?.leave();
  }

  // @ts-expect-error an event that does not exist
  ed.on('save', () => {});
  // @ts-expect-error a snapshot is not a number
  ed.setJSON(5);
  // @ts-expect-error kind is a number
  const wrong: string = first.kind;
  void wrong;
  return ed;
}
