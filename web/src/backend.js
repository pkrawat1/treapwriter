// Backend loader (spec §5 / Lane C): tries the real wasm-pack `--target web`
// build first, falls back to the JS mock on any failure (missing pkg/ dir before
// Lane B lands, load error, wrong exports, etc). Both expose the identical
// `TpwEditor` / `TpwServer` API, so callers never need to know which is active
// beyond the returned `name` (shown in the HUD).
export async function loadBackend() {
  try {
    const mod = await import('../pkg/treapwriter_wasm.js');
    if (typeof mod.default !== 'function') {
      throw new Error('wasm module has no default init() export');
    }
    await mod.default();
    if (!mod.TpwEditor || !mod.TpwServer) {
      throw new Error('wasm module missing TpwEditor/TpwServer exports');
    }
    // Lane A/B (Rust core + WASM bindings) run in parallel with this v0.2 web
    // lane and land the marks surface (§10.5) separately; a `pkg/` build built
    // before that lands is still a valid v0.1 backend, just missing
    // toggleMark/marksAt. Feature-detect rather than hard-require them, so an
    // in-progress WASM rebuild degrades to the mock instead of throwing at
    // startup — real marks support picks itself back up automatically once
    // Lane B's build lands with those methods present.
    const probe = new mod.TpwEditor();
    if (typeof probe.toggleMark !== 'function' || typeof probe.marksAt !== 'function') {
      throw new Error('wasm build predates the v0.2 marks surface (toggleMark/marksAt) — see spec §10.5');
    }
    console.log('[treapwriter] backend: wasm (web/pkg/treapwriter_wasm.js)');
    return { TpwEditor: mod.TpwEditor, TpwServer: mod.TpwServer, name: 'wasm' };
  } catch (err) {
    console.warn('[treapwriter] wasm backend unavailable, falling back to mock:', err?.message ?? err);
    const mock = await import('./mock-editor.js');
    return { TpwEditor: mock.TpwEditor, TpwServer: mock.TpwServer, name: 'mock' };
  }
}
