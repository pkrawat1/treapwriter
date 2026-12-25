// The other thread of find-trial.js: runs a pattern over the document's text
// the way find-core.js does, block by block, and says when it is through.
// Nothing comes back but that. The page then runs the same search itself,
// and takes about as long over it.
self.onmessage = ({ data: { id, raw, source, flags, sep, limit } }) => {
  const re = new RegExp(source, flags);
  const cut = new RegExp(sep, 'g');
  let found = 0;
  for (let from = 0; from <= raw.length && found < limit;) {
    cut.lastIndex = from;
    const next = cut.exec(raw);
    const end = next ? next.index : raw.length;
    if (end > from) {
      const block = raw.slice(from, end);
      re.lastIndex = 0;
      let m;
      while (found < limit && (m = re.exec(block))) {
        if (m[0].length === 0) re.lastIndex++;
        else found++;
      }
    }
    from = end + 1;
  }
  self.postMessage({ id });
};
