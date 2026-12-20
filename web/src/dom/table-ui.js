// Row and column controls for the table holding the selection. The bar
// sits in the margin the stylesheet reserves above every table, positioned
// from the table's offsetTop inside the same scrolling page, so it moves
// with the table and never covers the text being edited.
const ACTIONS = [
  ['Row above', 'insertRow', (h) => h.r],
  ['Row below', 'insertRow', (h) => h.r + 1],
  ['Col left', 'insertCol', (h) => h.c],
  ['Col right', 'insertCol', (h) => h.c + 1],
  ['Delete row', 'deleteRow', (h) => h.r],
  ['Delete col', 'deleteCol', (h) => h.c],
  ['Delete table', 'deleteTable', () => 0],
];

export class TableToolbar {
  constructor(view, page) {
    this.view = view;
    this.page = page;
    const doc = page.ownerDocument;
    this.el = doc.createElement('div');
    this.el.className = 'wg-table-toolbar';
    this.el.setAttribute('contenteditable', 'false');
    this.el.setAttribute('role', 'toolbar');
    this.el.setAttribute('aria-label', 'Table');
    this.el.hidden = true;
    for (const [label, op, at] of ACTIONS) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.dataset.op = op;
      // Keep focus and the selection in the document.
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => {
        const t = this.view.tableAtSelection();
        if (!t?.here) return;
        this.view.tableOp(op, at(t.here));
        this.view.focus();
        this.update();
      });
      this.el.appendChild(b);
    }
    page.appendChild(this.el);
  }

  update() {
    const t = this.view.tableAtSelection();
    if (!t?.table.el?.isConnected) {
      this.el.hidden = true;
      return;
    }
    const table = t.table.el;
    const pageBox = this.page.getBoundingClientRect();
    const box = table.getBoundingClientRect();
    this.el.hidden = false;
    const top = box.top - pageBox.top - this.el.offsetHeight - 4;
    this.el.style.top = `${Math.round(top)}px`;
    this.el.style.left = `${Math.round(box.left - pageBox.left)}px`;
  }
}
