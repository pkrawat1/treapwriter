// Hub and WsTransport call collabReceive on the editor they were given and
// only then report the batch. A DomView has to see the batch go in instead,
// to carry its selection, undo selections and any IME composition through
// it, so the transports get this stand-in: the core for everything else,
// the current view's applyRemote for collabReceive. `getView` is a function
// because a transport outlives views (WsTransport reloads on reset). The view
// also hears whether the transport is connected, as `collabStatus(status)`.
export function routeRemote(editor, getView) {
  return new Proxy(editor, {
    get(target, key) {
      if (key === 'collabReceive') {
        return (batch, own, positions) => {
          const view = getView();
          const extra = Array.from(positions ?? []);
          return view ? view.applyRemote(batch, own, extra) : Array.from(target.collabReceive(batch, own, extra));
        };
      }
      if (key === 'collabStatus') return (status) => getView()?.setConnected(status === 'online');
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
