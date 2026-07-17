// Backend loader (spec §5 / Lane C): tries the real wasm-pack `--target web`
// build first, falls back to the JS mock on any failure (missing pkg/ dir before
// Lane B lands, load error, wrong exports, etc). Both expose the identical
// `WgEditor` / `WgServer` API, so callers never need to know which is active
// beyond the returned `name` (shown in the HUD).
export async function loadBackend() {
  try {
    const mod = await import('../pkg/wordgard_wasm.js');
    if (typeof mod.default !== 'function') {
      throw new Error('wasm module has no default init() export');
    }
    await mod.default();
    if (!mod.WgEditor || !mod.WgServer) {
      throw new Error('wasm module missing WgEditor/WgServer exports');
    }
    console.log('[wordgard] backend: wasm (web/pkg/wordgard_wasm.js)');
    return { WgEditor: mod.WgEditor, WgServer: mod.WgServer, name: 'wasm' };
  } catch (err) {
    console.warn('[wordgard] wasm backend unavailable, falling back to mock:', err?.message ?? err);
    const mock = await import('./mock-editor.js');
    return { WgEditor: mock.WgEditor, WgServer: mock.WgServer, name: 'mock' };
  }
}
