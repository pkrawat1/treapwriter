//! Replays every committed real-ProseMirror fixture
//! (`tests/fixtures/*.json`, produced by `tools/pm-fixtures/generate.mjs` —
//! see the crate README's "Fixture validation" section) through the bridge:
//! import `doc_before`, apply each step in order (resyncing with that
//! step's own `doc_after_step` snapshot whenever `apply_step` returns
//! `NeedsResync`, then continuing), and assert `verify(doc_after)` is clean
//! at the end. `cargo test` never invokes node — fixtures are plain
//! committed JSON, read directly.
//!
//! Two cross-fixture assertions close out the suite: at least one fixture
//! must replay its entire step sequence natively (zero resyncs), and at
//! least one must trigger at least one resync — otherwise this suite could
//! pass while only ever exercising one of the two paths `apply_step`/
//! `resync` exist to cover.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use treapwriter_pm_bridge::{apply_step, import_doc, resync, verify, StepOutcome};

fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn fixture_files() -> Vec<PathBuf> {
    let dir = fixtures_dir();
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("reading fixtures dir {}: {}", dir.display(), e))
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|ext| ext == "json"))
        .collect();
    files.sort();
    assert!(
        !files.is_empty(),
        "no fixture files found in {} — did tools/pm-fixtures/generate.mjs run?",
        dir.display()
    );
    files
}

/// Replays one fixture file. Returns `(fixture_name, resynced)` — `resynced`
/// is true iff at least one step in this fixture hit `NeedsResync`.
fn replay_fixture(path: &Path) -> (String, bool) {
    let text = fs::read_to_string(path)
        .unwrap_or_else(|e| panic!("reading {}: {}", path.display(), e));
    let doc: Value = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("parsing {}: {}", path.display(), e));

    let name = doc
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_else(|| path.to_str().unwrap())
        .to_string();
    let doc_before = doc.get("doc_before").unwrap_or_else(|| {
        panic!("{name}: fixture missing doc_before");
    });
    let doc_after = doc.get("doc_after").unwrap_or_else(|| {
        panic!("{name}: fixture missing doc_after");
    });
    let steps = doc
        .get("steps")
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("{name}: fixture missing steps array"));

    let (mut bridge, _report) = import_doc(doc_before, 1, 1_000)
        .unwrap_or_else(|e| panic!("{name}: import_doc(doc_before) failed: {e:?}"));

    let mut resynced = false;
    for (i, step) in steps.iter().enumerate() {
        let step_json = step
            .get("json")
            .unwrap_or_else(|| panic!("{name}: step {i} missing json"));
        let author = step
            .get("author")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| panic!("{name}: step {i} missing author")) as u32;
        let doc_after_step = step
            .get("doc_after_step")
            .unwrap_or_else(|| panic!("{name}: step {i} missing doc_after_step"));
        let time_ms = 2_000 + i as u64 * 1_000;

        match apply_step(&mut bridge, step_json, author, time_ms) {
            Ok(StepOutcome::Applied) => {}
            Ok(StepOutcome::NeedsResync(reason)) => {
                resynced = true;
                resync(&mut bridge, doc_after_step, author, time_ms).unwrap_or_else(|e| {
                    panic!("{name}: resync after step {i} ({reason}) failed: {e:?}")
                });
            }
            Err(e) => panic!("{name}: apply_step errored on step {i}: {e:?}"),
        }
    }

    let divergences = verify(&bridge, doc_after);
    assert!(
        divergences.is_empty(),
        "{name}: verify(doc_after) found divergences: {divergences:?}"
    );

    (name, resynced)
}

#[test]
fn all_fixtures_replay_clean() {
    let mut any_native_only = false;
    let mut any_resynced = false;

    for path in fixture_files() {
        let (name, resynced) = replay_fixture(&path);
        if resynced {
            any_resynced = true;
        } else {
            any_native_only = true;
        }
        eprintln!(
            "replayed {name}: {}",
            if resynced { "resynced at least once" } else { "fully native, no resync" }
        );
    }

    assert!(
        any_native_only,
        "expected at least one fixture to replay its whole step sequence via the native \
         apply_step path with zero resyncs (native path coverage)"
    );
    assert!(
        any_resynced,
        "expected at least one fixture to trigger at least one NeedsResync/resync \
         (resync path coverage)"
    );
}
