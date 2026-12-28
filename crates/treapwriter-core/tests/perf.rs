//! Performance sanity: a big document with many small edits must stay far from
//! O(n)-per-edit. Bounds are deliberately generous (debug build) — the point is
//! to catch an accidental full-document copy on the hot path, not to benchmark.

use std::time::{Duration, Instant};
use treapwriter_core::{CollabServer, Editor};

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

    // Warm-up call, kept out of the timed loop.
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

/// Interleaved edit + render on a doc with many blocks: each edit patches the
/// structure index in place, so a render right after it should not rescan
/// the document. Guards against a regression where an edit invalidates the
/// index (one O(doc length) scan per edit) or `blocks()` rescans per call.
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

/// Rebasing takes every edit made offline past every one the others made
/// meanwhile. As long as each pair was rewritten this took minutes here.
#[test]
fn rejoining_after_long_offline_work() {
    const EDITS: usize = 2000;
    let line = "The quick brown fox jumps over the lazy dog. ".repeat(5);
    let (mut a, mut b) = (Editor::new(), Editor::new());
    let mut server = CollabServer::new();
    for e in [&mut a, &mut b] {
        e.load(&vec![line.as_str(); 1000].join("\n"), 0);
    }

    let mut rng = 7usize;
    for (e, author) in [(&mut a, 1), (&mut b, 2)] {
        for i in 0..EDITS {
            rng = rng * 48271 % 0x7FFF_FFFF;
            let at = 1 + rng % (e.len() - 5);
            // Far enough apart in time to be undone one by one.
            e.apply_edit(at, at + 3, "", author, 5000.0 * i as f64, None);
        }
    }
    let sent = a.collab_sendable().unwrap();
    server.try_receive(sent.version, sent.batch.clone()).unwrap();
    a.collab_receive(sent.batch, true, &[]);

    let start = Instant::now();
    for batch in server.changes_since(b.collab_version()) {
        b.collab_receive(batch, false, &[]);
    }
    let elapsed = start.elapsed();

    while let Some(sent) = b.collab_sendable() {
        server.try_receive(sent.version, sent.batch.clone()).unwrap();
        b.collab_receive(sent.batch.clone(), true, &[]);
        a.collab_receive(sent.batch, false, &[]);
    }
    assert_eq!(a.doc_hash(), b.doc_hash());
    println!("rejoined in {elapsed:?}");
    assert!(
        elapsed < Duration::from_secs(20),
        "{EDITS} edits past {EDITS} took {elapsed:?}"
    );
}

/// Somebody who types is a batch for each key, and whoever comes back from
/// working offline has to take in all of them. While each went past every step
/// that waits by itself, 5,000 on 5,000 held a page up for 14 s. The page is
/// short, as a debug build walks all of it after each batch to check it.
#[test]
fn rejoining_after_others_typed_key_by_key() {
    const KEYS: usize = 4000;
    let line = "The quick brown fox jumps over the lazy dog. ".repeat(5);
    let (mut a, mut b) = (Editor::new(), Editor::new());
    let mut server = CollabServer::new();
    for e in [&mut a, &mut b] {
        e.load(&vec![line.as_str(); 60].join("\n"), 0);
    }
    for i in 0..KEYS {
        // Here and there, so that they are not joined to fewer steps.
        let at = 300 + 2 * i;
        b.apply_edit(at, at + 1, "", 2, 5000.0 * i as f64, None);
        a.apply_edit(2 + i, 2 + i, "x", 1, 100.0 * i as f64, None);
        let sent = a.collab_sendable().unwrap();
        server.try_receive(sent.version, sent.batch.clone()).unwrap();
        a.collab_receive(sent.batch, true, &[]);
    }
    assert_eq!(b.collab_pending_count(), KEYS);

    let start = Instant::now();
    for batch in server.changes_since(0) {
        b.collab_receive(batch, false, &[]);
    }
    let elapsed = start.elapsed();

    let sent = b.collab_sendable().unwrap();
    server.try_receive(sent.version, sent.batch.clone()).unwrap();
    b.collab_receive(sent.batch.clone(), true, &[]);
    a.collab_receive(sent.batch, false, &[]);
    assert_eq!(a.doc_hash(), b.doc_hash());
    println!("caught up in {elapsed:?}");
    assert!(
        elapsed < Duration::from_secs(60),
        "{KEYS} batches past {KEYS} steps took {elapsed:?}"
    );
}
