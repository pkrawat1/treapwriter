// The pictures of a document that are on the network, for a file that has to
// carry them (a .docx). The address of one can be anybody's: a peer's, a
// pasted page's. A server that sends without end, or accepts and then says
// nothing, would keep the file from ever being saved, with no word of why,
// so each picture has a time and a size it must come in. One that does not
// is left out like one that fails, and the file has its alternative text.

export const IMAGE_FETCH = {
  // For one picture, from asking to its last byte.
  timeoutMs: 20000,
  // More than any picture a page shows; a .docx of several is still a file
  // that can be sent.
  maxBytes: 32 * 1024 * 1024,
};

export function remoteImages(blocks, out = new Set()) {
  for (const b of blocks) {
    if (b.image && /^https?:/i.test(b.image.src)) out.add(b.image.src);
    if (b.table) for (const row of b.table.rows) for (const c of row) remoteImages(c.blocks, out);
  }
  return out;
}

// The bytes of `src`, or null when it fails, is too large or takes too long.
async function fetchImage(src, { fetch, timeoutMs, maxBytes }) {
  const abort = new AbortController();
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const read = async () => {
    const res = await fetch(src, { signal: abort.signal });
    if (!res.ok) return null;
    if (Number(res.headers?.get('content-length')) > maxBytes) return null;
    // Counted as they come: the length a server states is whatever it says.
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) return null;
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };
  try {
    return await Promise.race([read(), late]);
  } catch {
    // CORS, offline, or ended from here.
    return null;
  } finally {
    clearTimeout(timer);
    // Ends what is still under way, whichever way this came out.
    abort.abort();
  }
}

// src -> bytes for every remote picture in `blocks` that could be had.
export async function fetchImages(blocks, opts = {}) {
  const with_ = { fetch: globalThis.fetch, ...IMAGE_FETCH, ...opts };
  const got = new Map();
  await Promise.all([...remoteImages(blocks)].map(async (src) => {
    const bytes = await fetchImage(src, with_);
    if (bytes) got.set(src, bytes);
  }));
  return got;
}
