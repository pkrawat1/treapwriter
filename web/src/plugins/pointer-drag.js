// One-pointer drag state machine shared by the image resize handle and the
// table column grips. Pointer Events rather than Mouse Events so touch and pen
// drive the same path as a mouse.
//
// Three failure modes the widgets used to have, and why this exists:
// - A touch gesture the browser takes over (scroll, pinch, OS gesture) ends
//   in `pointercancel`, never `pointerup`. Without a cancel path the drag
//   stays active forever, and the image island's update() early-returns on
//   it, so the island stops repainting for good.
// - A second pointerdown used to overwrite the cleanup closure and leak the
//   first listener pair. A down from another pointer (a second finger) is
//   refused, and moves/ups from any other pointer id are ignored. A down from
//   the SAME pointer id means its up was lost (a rebuild removed the handle
//   that held capture), since a pointer cannot be pressed twice: the stale
//   session is cancelled and the new drag starts, so a lost up never wedges
//   the widget.
// - Without pointer capture, a fast drag that leaves the handle or the
//   window can lose its moves. Capture keeps them targeted at the handle, and
//   they still bubble to the document where the listeners live.
//
// The widgets also need the handle's `touch-action: none` (style.css), or
// the browser claims a touch drag for panning and cancels it immediately.
export function createPointerDrag({ onMove, onEnd, onCancel }) {
  let session = null;

  function detach() {
    if (!session) return;
    const { doc, move, up, cancel } = session;
    doc.removeEventListener('pointermove', move);
    doc.removeEventListener('pointerup', up);
    doc.removeEventListener('pointercancel', cancel);
    session = null;
  }

  return {
    get active() {
      return session !== null;
    },

    // Returns whether a drag started, so callers can skip their own setup on
    // a refused start.
    start(e, handle) {
      if (e.button != null && e.button !== 0) return false;
      if (session) {
        if (session.id !== e.pointerId) return false;
        detach();
        onCancel?.(e);
      }
      e.preventDefault?.();
      const doc = handle.ownerDocument;
      const id = e.pointerId;
      const startX = e.clientX;
      const mine = (evt) => evt.pointerId === id;
      const move = (evt) => {
        if (mine(evt)) onMove?.(evt.clientX - startX, evt);
      };
      const up = (evt) => {
        if (!mine(evt)) return;
        detach();
        onEnd?.(evt);
      };
      const cancel = (evt) => {
        if (!mine(evt)) return;
        detach();
        onCancel?.(evt);
      };
      session = { doc, id, move, up, cancel };
      doc.addEventListener('pointermove', move);
      doc.addEventListener('pointerup', up);
      doc.addEventListener('pointercancel', cancel);
      try {
        handle.setPointerCapture?.(id);
      } catch {
        // Capture is an improvement, not a requirement: a synthetic or
        // already-released pointer id throws, and document listeners still
        // see the gesture.
      }
      return true;
    },

    // Tears down without reporting an outcome, for a widget being destroyed
    // mid-drag: neither committing nor reverting makes sense on an instance
    // that is going away.
    abort() {
      detach();
    },
  };
}
