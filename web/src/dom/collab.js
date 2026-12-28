// Hub and WsTransport call collabReceive on the editor they were given and
// only then report the batch. A DomView has to see the batch go in instead,
// to carry its selection, undo selections and any IME composition through
// it, so the transports get this stand-in: the core for everything else,
// the current view's applyRemote for collabReceive. `getView` is a function
// because a transport outlives views (WsTransport reloads on reset). The view
// also hears whether the transport is connected, as `collabStatus(status)`,
// and `collabReceiveAll` gives it several batches of peers to draw at once.
export function routeRemote(editor, getView) {
  const receive = (target) => (batch, own, positions) => {
    const view = getView();
    const extra = Array.from(positions ?? []);
    return view ? view.applyRemote(batch, own, extra) : Array.from(target.collabReceive(batch, own, extra));
  };
  return new Proxy(editor, {
    get(target, key) {
      if (key === 'collabReceive') return receive(target);
      if (key === 'collabReceiveAll') {
        return (batches, positions) => {
          if (getView()) return receive(target)(batches, false, positions);
          let mapped = positions;
          for (const batch of batches) mapped = receive(target)(batch, false, mapped);
          return mapped;
        };
      }
      if (key === 'collabStatus') return (status) => getView()?.setConnected(status === 'online');
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
