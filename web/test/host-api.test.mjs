// The host API on the JS mock: the change feed, untracked edits and setters
// that say whether they applied. The scenarios are shared with the wasm
// suite (crates/treapwriter-wasm/tests-node/host-api.test.mjs), which holds the
// real core to the same expectations.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { TpwEditor } from '../src/mock-editor.js';
import { scenarios } from './host-api-scenarios.mjs';

describe('host API scenarios (mock)', () => {
  for (const s of scenarios) {
    test(s.name, () => {
      assert.deepEqual(s.run({ TpwEditor }), s.expected);
    });
  }
});
