// Printing a virtualized document. The browser prints the DOM it has, which
// for a long document is only the blocks near the viewport, so the whole
// document is rendered for the duration of the print and the window comes
// back afterwards. Past `maxBlocks` that render would stall the tab for
// seconds, so a notice prints instead of a silently truncated document.

export const PRINT_MAX_BLOCKS = 5000;

export class PrintPrep {
  constructor(getView, { maxBlocks = PRINT_MAX_BLOCKS } = {}) {
    this.getView = getView;
    this.maxBlocks = maxBlocks;
    this.saved = null;
    this.notice = null;
    this.onBefore = () => this.prepare();
    this.onAfter = () => this.restore();
    window.addEventListener('beforeprint', this.onBefore);
    window.addEventListener('afterprint', this.onAfter);
    // Some browsers print a preview without firing beforeprint first.
    this.mql = window.matchMedia?.('print');
    this.onMedia = (e) => (e.matches ? this.prepare() : this.restore());
    this.mql?.addEventListener?.('change', this.onMedia);
  }

  // Idempotent: beforeprint and the media query can both fire.
  prepare() {
    if (this.saved || this.notice) return;
    const view = this.getView();
    const count = view.editor.blockCount();
    if (!view._heights) return;
    if (count > this.maxBlocks) {
      const el = document.createElement('div');
      el.className = 'wg-print-notice';
      el.setAttribute('data-active', '');
      el.textContent = `This document has ${count.toLocaleString()} blocks, too many to print in one go. Only the part on screen is printed; export to Word or HTML to print all of it.`;
      view.root.parentNode.insertBefore(el, view.root);
      this.notice = el;
      return;
    }
    this.saved = { view, heights: view._heights, virtualizeAbove: view.virtualizeAbove };
    view.virtualizeAbove = Infinity;
    view._sync();
  }

  restore() {
    if (this.notice) {
      this.notice.remove();
      this.notice = null;
    }
    const s = this.saved;
    if (!s) return;
    this.saved = null;
    s.view.virtualizeAbove = s.virtualizeAbove;
    // Keeping the measured heights stops the spacers from jumping back to
    // estimates, which would move the page under the reader's scroll.
    s.view._heights = s.heights;
    s.view._sync();
  }

  destroy() {
    window.removeEventListener('beforeprint', this.onBefore);
    window.removeEventListener('afterprint', this.onAfter);
    this.mql?.removeEventListener?.('change', this.onMedia);
    this.restore();
  }
}
