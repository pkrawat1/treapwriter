//! An editor of one person (`set_alone`) does not keep the steps of a whole
//! day, and nobody can tell from what it does.

use treapwriter_core::Editor;

fn rng(seed: &mut u64) -> usize {
    *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
    (*seed >> 33) as usize
}

fn loaded(alone: bool) -> Editor {
    let mut e = Editor::new();
    e.load("one line of a report\nand the next\nand a third", 0);
    e.set_undo_coalesce_ms(500.0);
    e.set_alone(alone);
    e
}

/// The same minute of work in both: typing, deleting, formats, new paragraphs
/// and undo, here and there in the text.
fn work(editors: &mut [Editor; 2], seed: &mut u64, now: &mut f64) {
    let place = rng(seed);
    let kind = rng(seed) % 10;
    let many = 3 + rng(seed) % 30;
    *now += 2000.0;
    for e in editors.iter_mut() {
        // A caret goes in a paragraph, and no place between two of them.
        let text = e.text(0, e.len());
        let places: Vec<usize> = text.char_indices().map(|c| c.0).filter(|&i| text[i..].starts_with('e')).collect();
        let units = |byte: usize| text[..byte].encode_utf16().count();
        let at = units(places[place % places.len()]);
        match kind {
            0 => {
                e.apply_edit(at, at, "\n", 1, *now, None);
            }
            1 => {
                // No two of these are ever joined.
                for i in 0..many {
                    e.toggle_mark(at, at + 1, 1, i % 2 == 0, 1, *now + i as f64);
                }
            }
            2 => {
                for _ in 0..many % 6 {
                    e.undo();
                }
            }
            3 => {
                for _ in 0..many % 6 {
                    e.undo();
                }
                for _ in 0..many % 4 {
                    e.redo();
                }
            }
            _ => {
                e.begin_undo_group();
                e.end_undo_group();
                for i in 0..many {
                    e.apply_edit(at + i, at + i, if i % 6 == 5 { " " } else { "e" }, 1, *now + i as f64 * 80.0, None);
                }
                if many % 3 == 0 {
                    e.apply_edit(at + many - 1, at + many, "", 1, *now + many as f64 * 80.0, None);
                }
            }
        }
    }
}

#[test]
fn a_day_alone_keeps_few_steps_and_every_undo() {
    let mut seed = 7919u64;
    let mut now = 1.0;
    let mut both = [loaded(true), loaded(false)];
    let mut most = 0;
    for i in 0..900 {
        work(&mut both, &mut seed, &mut now);
        most = most.max(both[0].collab_pending_count());
        if i % 50 == 0 {
            assert_eq!(both[0].doc_hash(), both[1].doc_hash(), "step {i}");
        }
    }
    assert!(most < 1200, "kept {most} steps");
    assert!(both[1].collab_pending_count() > most + most / 2, "the other kept {}", both[1].collab_pending_count());
    assert_eq!(both[0].collab_version(), 0, "it is in no session");
    let [a, b] = &mut both;
    for i in 0..600 {
        assert_eq!(a.undo(), b.undo());
        assert_eq!(a.doc_hash(), b.doc_hash(), "undo {i}");
        assert_eq!(a.can_undo(), b.can_undo());
    }
    for i in 0..600 {
        assert_eq!(a.redo(), b.redo());
        assert_eq!(a.doc_hash(), b.doc_hash(), "redo {i}");
    }
}

#[test]
fn a_session_can_still_begin_until_steps_are_gone() {
    let type_on = |e: &mut Editor, n: usize| {
        for i in 0..n {
            // Far apart in time, so that no two are joined.
            e.apply_edit(1, 1, "e", 1, i as f64 * 9000.0, None);
        }
    };
    let mut e = loaded(true);
    type_on(&mut e, 500);
    assert_eq!(e.collab_sendable().unwrap().batch.len(), 500);
    type_on(&mut e, 2000);
    assert!(!e.has_let_go(), "asking for the steps keeps them");
    assert!(e.collab_pending_count() >= 1500);

    let mut e = loaded(true);
    type_on(&mut e, 3000);
    assert!(e.has_let_go());
    assert!(e.collab_sendable().is_none());
    e.load("anew", 0);
    assert!(!e.has_let_go());
    type_on(&mut e, 3);
    assert_eq!(e.collab_sendable().unwrap().batch.len(), 3);
}

#[test]
fn a_change_from_somebody_else_begins_a_session() {
    let mut e = loaded(true);
    let mut other = loaded(true);
    other.apply_edit(1, 1, "o", 2, 1.0, None);
    let theirs = other.collab_sendable().unwrap().batch;
    let count = theirs.len() as u64;
    e.try_collab_receive(theirs, false, &[]).unwrap();
    assert_eq!(e.collab_version(), count);
    for i in 0..3000 {
        e.apply_edit(1, 1, "e", 1, i as f64 * 9000.0, None);
    }
    assert!(!e.has_let_go());
}
