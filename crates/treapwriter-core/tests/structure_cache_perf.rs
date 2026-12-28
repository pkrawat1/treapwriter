//! Cost of the first block query after an edit on a web-demo-sized document
//! (~10.5M UTF-16 units, ~190k paragraph blocks), the case live profiling of
//! the wasm demo flagged: every keystroke used to pay a whole-document
//! sentinel rescan on the next `block_at`.
//!
//! Ignored by default because building the document takes seconds. Run with
//! `cargo test -p treapwriter-core --release --test structure_cache_perf -- --ignored --nocapture`.

use std::time::{Duration, Instant};
use treapwriter_core::Editor;

const WORDS: [&str; 9] = [
    "lorem", "ipsum", "dolor", "sit", "amet", "treapwriter", "rust", "editor", "beta",
];

/// Deterministic stand-in for web/src/bigdoc.js: line lengths cycle through
/// 0..=110 (mean ~55), which lands on the profiled ~190k blocks at ~10.5M units.
fn big_doc() -> String {
    let mut out = String::with_capacity(11_000_000);
    let mut i = 0usize;
    while out.len() < 10_500_000 {
        let target = (i * 41) % 111;
        let mut line = String::new();
        let mut w = i;
        while line.len() < target {
            if !line.is_empty() {
                line.push(' ');
            }
            line.push_str(WORDS[w % WORDS.len()]);
            w += 1;
        }
        line.truncate(target);
        out.push_str(&line);
        out.push('\n');
        i += 1;
    }
    out
}

fn time<T>(f: impl FnOnce() -> T) -> (T, Duration) {
    let t = Instant::now();
    let v = f();
    (v, t.elapsed())
}

/// A position inside the text of the block whose open token sits at or after
/// `target`, so the edit is a plain text edit rather than a gap insert.
fn inside_block(e: &Editor, target: usize) -> usize {
    let idx = e.block_at(target);
    let mut pos = target.max(1);
    while e.block_at(pos) == idx && pos < e.len() {
        let t = e.text(pos, pos + 1);
        if !t.starts_with('\u{FDD0}') && !t.starts_with('\u{FDD1}') {
            return pos;
        }
        pos += 1;
    }
    target
}

#[test]
#[ignore]
fn first_block_query_after_edit_on_10m_doc() {
    let text = big_doc();
    let mut e = Editor::new();
    let (_, load) = time(|| e.load(&text, 1));
    let blocks = e.block_count();
    println!(
        "doc: {:.2}M units, {} blocks, load {:?}",
        e.len() as f64 / 1e6,
        blocks,
        load
    );
    let (_, cold) = time(|| e.block_at(0));
    println!("first block_at after load: {cold:?}");

    let mut worst = Duration::ZERO;
    let mut t = 1.0;
    for (label, frac) in [("start", 0.0), ("middle", 0.5), ("end", 0.999)] {
        let target = (e.len() as f64 * frac) as usize;
        let pos = inside_block(&e, target);
        let (_, edit) = time(|| e.apply_edit(pos, pos, "x", 1, t, None));
        t += 1.0;
        let (idx, first) = time(|| e.block_at(pos));
        let (_, viewport) = time(|| e.blocks(idx, idx + 60));
        println!(
            "text insert at {label:>6}: apply_edit {edit:?}, first block_at {first:?}, blocks(60) {viewport:?}"
        );
        worst = worst.max(first);
    }

    for (label, frac) in [("start", 0.0), ("middle", 0.5), ("end", 0.999)] {
        let target = (e.len() as f64 * frac) as usize;
        let pos = inside_block(&e, target);
        let before = e.block_count();
        let (_, edit) = time(|| e.apply_edit(pos, pos, "\n", 1, t, None));
        t += 1.0;
        let (_, first) = time(|| e.block_at(pos));
        assert_eq!(e.block_count(), before + 1);
        println!("enter (split) at {label:>6}: apply_edit {edit:?}, first block_at {first:?}");
        worst = worst.max(first);

        // Backspace at the start of the new block merges it back.
        let idx = e.block_at(pos + 2);
        let open = (0..e.len())
            .skip(pos)
            .find(|&p| e.text(p, p + 1).starts_with('\u{FDD0}'))
            .unwrap();
        let (_, edit) = time(|| e.apply_edit(open - 1, open + 1, "", 1, t, None));
        t += 1.0;
        let (_, first) = time(|| e.block_at(pos));
        assert_eq!(
            e.block_count(),
            before,
            "backspace at block {idx} should merge"
        );
        println!("backspace (merge) {label:>4}: apply_edit {edit:?}, first block_at {first:?}");
        // A join's container check once rescanned the doc up to the caret.
        assert!(
            edit < Duration::from_millis(2),
            "backspace merge at {label} took {edit:?}"
        );
        worst = worst.max(first);
    }
    println!("worst first block query after an edit: {worst:?}");

    // A structural edit inside a table rescans the whole top-level table, so
    // its cost grows with the table, not the document.
    for rows in [10, 500] {
        let at = inside_block(&e, e.len() / 3);
        let (_, edit) = time(|| e.insert_table(at, rows, 4, 1, t));
        t += 1.0;
        let (_, first) = time(|| e.block_at(at));
        println!("insert {rows}x4 table: apply {edit:?}, first block_at {first:?}");
        // The first empty cell paragraph: an open token at depth 3.
        let cell = (at..e.len())
            .find(|&p| {
                e.text(p - 1, p).starts_with('\u{FDD0}')
                    && e.blocks(e.block_at(p - 1), e.block_at(p - 1) + 1)[0].depth == 3
            })
            .unwrap();
        let (_, edit) = time(|| e.apply_edit(cell, cell, "x", 1, t, None));
        t += 1.0;
        let (_, first) = time(|| e.block_at(cell));
        println!("  type in a cell: apply_edit {edit:?}, first block_at {first:?}");
        let (_, edit) = time(|| e.apply_edit(cell + 1, cell + 1, "\n", 1, t, None));
        t += 1.0;
        let (_, first) = time(|| e.block_at(cell));
        println!("  enter in a cell: apply_edit {edit:?}, first block_at {first:?}");
    }
}
