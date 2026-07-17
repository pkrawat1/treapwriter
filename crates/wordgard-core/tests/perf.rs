//! Performance sanity: a big document with many small edits must stay far from
//! O(n)-per-edit. Bounds are deliberately generous (debug build) — the point is
//! to catch an accidental full-document copy on the hot path, not to benchmark.

use std::time::{Duration, Instant};
use wordgard_core::Editor;

#[test]
fn thousand_edits_on_2mb_doc() {
    // ~2 MB synthetic document.
    let unit = "lorem ipsum dolor sit amet consectetur ";
    let text = unit.repeat(2_000_000 / unit.len() + 1);
    assert!(text.len() >= 2_000_000);

    let mut e = Editor::new();
    e.load(&text, 1);
    assert!(e.check_invariants());

    // 1000 random single-char edits (deterministic xorshift positions).
    let mut rng: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut next = || {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        rng
    };

    let start = Instant::now();
    for i in 0..1000 {
        let len = e.len();
        let pos = (next() as usize) % (len + 1);
        if i % 4 == 0 && len > 0 {
            let from = pos.min(len - 1);
            e.apply_edit(from, from + 1, "", 2, i as f64, None);
        } else {
            e.apply_edit(pos, pos, "x", 2, i as f64, None);
        }
    }
    let elapsed = start.elapsed();

    assert!(e.check_invariants());
    assert!(
        elapsed < Duration::from_secs(2),
        "1000 edits on a 2 MB doc took {elapsed:?} (expected < 2s)"
    );
}

/// `Editor::blocks(viewport)` memoizes its sentinel-structure scan
/// (`compute_depths`/`compute_closes`) by doc revision (editor.rs
/// `StructureCache`). Repeated viewport calls between edits — the typical
/// "render on scroll" pattern — must not re-pay the O(doc length) scan each
/// time. Build a doc with many small paragraph blocks, call `blocks()` for a
/// small viewport window many times with no edits in between, and assert the
/// *steady-state* per-call cost stays far below what an O(total blocks) scan
/// per call would cost.
#[test]
fn repeated_blocks_viewport_calls_are_cheap_after_first() {
    let mut e = Editor::new();
    // ~10k paragraph blocks via newline-split load.
    let text = "line of text here\n".repeat(10_000);
    e.load(&text, 1);
    assert!(e.block_count() >= 10_000);

    // First call pays the O(doc length) scan and populates the cache.
    let _ = e.blocks(0, 20);

    // Steady state: 5000 more viewport calls with no edits in between.
    let start = Instant::now();
    for i in 0..5000 {
        let from = i % 9_900;
        let _ = e.blocks(from, from + 20);
    }
    let elapsed = start.elapsed();

    // Generous for a debug build (release is ~100ms for this workload; an
    // uncached O(doc length)-per-call scan takes ~2.5s in release, so this
    // bound still fails loudly if the cache stops hitting).
    assert!(
        elapsed < Duration::from_secs(10),
        "5000 cached-scan blocks(viewport) calls on a 10k-block doc took {elapsed:?} \
         (expected < 10s) — structure cache may not be hitting"
    );
}

/// Interleaved edit + render on a doc with many blocks: each edit invalidates
/// the structure cache (doc_revision bump) so the O(doc length) scan reruns,
/// but that's still just one scan per edit, not per render call. Guards
/// against a regression where `blocks()` is called multiple times per edit
/// (e.g. once for depths, once for closes, each re-scanning) or where the
/// cache fails to amortize across a realistic edit-then-render loop.
#[test]
fn interleaved_edits_and_viewport_renders_on_many_blocks() {
    let mut e = Editor::new();
    let text = "line of text here\n".repeat(5_000);
    e.load(&text, 1);
    assert!(e.block_count() >= 5_000);

    let start = Instant::now();
    for i in 0..500 {
        let len = e.len();
        let pos = (i * 37) % len.max(1);
        e.apply_edit(pos, pos, "x", 2, i as f64, None);
        let from = (i * 3) % 4_900;
        let _ = e.blocks(from, from + 20);
    }
    let elapsed = start.elapsed();

    assert!(e.check_invariants());
    assert!(
        elapsed < Duration::from_secs(10),
        "500 edit+render cycles on a 5k-block doc took {elapsed:?} (expected < 10s)"
    );
}
