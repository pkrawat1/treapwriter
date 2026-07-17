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
