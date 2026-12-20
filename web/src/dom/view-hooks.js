// Lets several add-ons (find bar, word count) listen to the same DomView
// callbacks without each replacing the one before it. DomView calls
// `this.onChange(...)`, `this.onRender()`, ... through instance properties,
// so the first listener wraps the property once and later ones join a set.
export function addHook(view, name, fn) {
  const registry = (view._hooks ??= new Map());
  let hooks = registry.get(name);
  if (!hooks) {
    hooks = new Set();
    registry.set(name, hooks);
    const prev = view[name];
    view[name] = (...args) => {
      const result = prev.apply(view, args);
      for (const hook of [...hooks]) hook(...args);
      return result;
    };
  }
  hooks.add(fn);
  return () => hooks.delete(fn);
}
