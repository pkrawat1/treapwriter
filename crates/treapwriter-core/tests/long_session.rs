//! What two editors in a session hold on to, by the bytes they have allocated:
//! the same work over and over, on a document that stays the same, has to
//! come to a level.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicIsize, Ordering};
use treapwriter_core::{CollabServer, Editor};

struct Counting;
static LIVE: AtomicIsize = AtomicIsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        LIVE.fetch_add(l.size() as isize, Ordering::Relaxed);
        System.alloc(l)
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        LIVE.fetch_sub(l.size() as isize, Ordering::Relaxed);
        System.dealloc(p, l)
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// Sends what `who` has, and hands everybody what they have not seen.
fn sync(server: &mut CollabServer, editors: &mut [Editor; 2], who: usize) {
    let Some(s) = editors[who].collab_sendable() else {
        return;
    };
    for b in server.changes_since(s.version) {
        editors[who].collab_receive(b, false, &[]);
    }
    let s = editors[who].collab_sendable().unwrap();
    server.try_receive(s.version, s.batch.clone()).unwrap();
    editors[who].collab_receive(s.batch.clone(), true, &[]);
    editors[1 - who].collab_receive(s.batch, false, &[]);
}

fn minute(server: &mut CollabServer, editors: &mut [Editor; 2], n: usize) {
    for who in 0..2 {
        let author = who as u16 + 1;
        let at = 1 + 40 * who + n % 20;
        let now = (n * 60_000) as f64;
        for i in 0..6 {
            editors[who].apply_edit(at + i, at + i, "a", author, now + i as f64 * 90.0, None);
            sync(server, editors, who);
        }
        let e = &mut editors[who];
        for i in (0..6).rev() {
            e.apply_edit(at + i, at + i + 1, "", author, now + 5000.0 - i as f64, None);
        }
        e.toggle_mark(at, at + 6, 1, true, author, now + 6000.0);
        e.begin_undo_group();
        e.note_answer(&format!("suggestion {n} of {who}"), n % 2 == 0);
        e.toggle_mark(at, at + 6, 1, false, author, now + 7000.0);
        e.end_undo_group();
        sync(server, editors, who);
        // Going back past other people's work is the slow part.
        if n % 10 == 0 {
            let e = &mut editors[who];
            e.undo();
            e.redo();
            e.apply_edit(at, at, "\n", author, now + 8000.0, None);
            e.undo();
            sync(server, editors, who);
        }
    }
}

#[test]
fn a_session_comes_to_a_level() {
    let text = "a line of the report with enough words in it to edit here and there\n".repeat(30);
    let mut editors = [Editor::new(), Editor::new()];
    for e in &mut editors {
        e.load(&text, 0);
        e.set_undo_coalesce_ms(500.0);
    }
    let mut n = 0;
    let mut stretch = |editors: &mut [Editor; 2], minutes: usize| {
        // The authority is another program, and keeps its own log.
        let mut server = CollabServer::starting_at(editors[0].collab_version());
        for _ in 0..minutes {
            minute(&mut server, editors, n);
            n += 1;
            server.forget_before(server.version());
        }
        assert_eq!(editors[0].doc_hash(), editors[1].doc_hash());
        drop(server);
        LIVE.load(Ordering::Relaxed) / 1000
    };
    // The lists are full after the first.
    let full = stretch(&mut editors, 240);
    let later = stretch(&mut editors, 200);
    println!("kB: {full}, {later}");
    assert!(later < full + full / 25, "kB: {full}, {later}");
}
