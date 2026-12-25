//! What an undo gives back once the core has forgotten the time of the edit. It
//! keeps the last 4,096 changes and 1 MiB of text to compare with, the last 2,048
//! deletions to show, and what stood where of the last 1,024 deleted texts.

use wordgard_core::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use wordgard_core::{AuthorId, CollabServer, Editor, Marks};

const A: AuthorId = 1;
const B: AuthorId = 2;
const C: AuthorId = 3;

/// What A deletes of the three lines and then B, from the first text to before
/// the second.
const CUTS: [[(&str, &str); 2]; 8] = [
    [("ick", "own"), ("qu", " fox")],
    [("qu", "ick"), ("ick", " fox")],
    [("ick", " fox"), ("qu", " fox")],
    [("own", "A head"), ("ick", "heading")],
    [("A head", "mps"), ("own", " over")],
    [("fox", "ading"), ("ading", "over")],
    [("ading", "over"), ("fox", "over")],
    [("The", "over"), ("over", "it")],
];

struct Three {
    a: Editor,
    b: Editor,
    c: Editor,
    server: CollabServer,
}

fn sync(e: &mut Editor, server: &mut CollabServer) {
    loop {
        for batch in server.changes_since(e.collab_version()) {
            e.try_collab_receive(batch, false, &[]).expect("sound");
        }
        let Some(out) = e.collab_sendable() else { return };
        server.try_receive(out.version, out.batch.clone()).unwrap();
        e.collab_receive(out.batch, true, &[]);
    }
}

fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The document with who wrote what of it, its marks and comments, and the
/// kinds and attributes of its blocks, a line for each group of three.
fn look(e: &Editor) -> Vec<String> {
    let text: Vec<u16> = e.text(0, e.len()).encode_utf16().collect();
    let blocks = e.blocks(0, e.block_count());
    let mut opened = blocks.iter();
    let mut out = String::new();
    let mut from = 0;
    for run in e.styled_spans(0, e.len()) {
        for c in String::from_utf16(&text[from..from + run.len]).unwrap().chars() {
            match c {
                SENTINEL_OPEN => {
                    let b = opened.next().unwrap();
                    out += &format!("({} {:?}:", b.kind, b.attrs);
                }
                SENTINEL_CLOSE => out.push(')'),
                _ => out.push(c),
            }
        }
        out += &format!("[{} {} {:?}]", run.author, run.marks, run.attrs);
        from += run.len;
    }
    out.split('#').map(String::from).collect()
}

/// Where `needle`, or what is left of it, is behind the `nth` "#".
fn find(e: &Editor, nth: usize, needle: &str) -> usize {
    let text = e.text(0, e.len());
    let from = text.match_indices('#').nth(nth).unwrap().0;
    let there = |k: usize| text[from..].find(&needle[k..]);
    let at = (0..needle.len() - 1).find_map(there).unwrap_or_else(|| panic!("no {needle:?} in {}", &text[from..]));
    units(&text[..from + at])
}

impl Three {
    /// The three lines for each of [`CUTS`], twice.
    fn new() -> Three {
        let groups = (0..2 * CUTS.len()).map(|_| "#\nThe quick brown fox\nA heading\njumps over it\n");
        let text = format!("{}#\nfar away", groups.collect::<String>());
        let mut n = Three { a: Editor::new(), b: Editor::new(), c: Editor::new(), server: CollabServer::new() };
        for e in [&mut n.a, &mut n.b, &mut n.c] {
            e.load(&text, 7);
        }
        for nth in 0..2 * CUTS.len() {
            let e = &mut n.c;
            let (quick, head) = (find(e, nth, "quick"), find(e, nth, "A head"));
            e.set_mark_attr(quick, quick + 11, "comment", Some("c1"), 8, 0.0);
            e.toggle_mark(quick + 3, quick + 9, Marks::BOLD, true, 8, 0.0);
            e.set_block_kind(head, head, 2, 8, 0.0);
            e.set_block_attr(head, head, "align", Some("center"), 8, 0.0);
        }
        n.settle();
        for e in [&mut n.a, &mut n.b, &mut n.c] {
            e.clear_history();
        }
        n
    }

    fn settle(&mut self) {
        for _ in 0..2 {
            for e in [&mut self.a, &mut self.b, &mut self.c] {
                sync(e, &mut self.server);
            }
        }
        assert_eq!(self.a.doc_hash(), self.b.doc_hash());
        assert_eq!(self.a.doc_hash(), self.c.doc_hash());
        assert!(self.a.check_invariants());
    }

    /// A and B delete their parts, `many` happens, and both undo and redo all of
    /// theirs, the one or the other first.
    fn delete_and_undo(&mut self, many: impl Fn(&mut Editor)) {
        let whole = look(&self.a);
        for nth in 0..2 * CUTS.len() {
            for (i, (from, to)) in CUTS[nth % CUTS.len()].iter().enumerate() {
                let (e, by) = if i == 0 { (&mut self.a, A) } else { (&mut self.b, B) };
                let (from, to) = (find(e, nth, from), find(e, nth, to));
                e.apply_edit(from, to, "", by, 1e5 + nth as f64 * 1e4, None);
                self.settle();
            }
        }
        let cut = look(&self.a);
        many(&mut self.c);
        self.settle();
        let turn = |n: &mut Three, nth: usize, i: usize, redo: bool| {
            let e = if (i == 0) == (nth < CUTS.len()) { &mut n.a } else { &mut n.b };
            assert!(if redo { e.redo() } else { e.undo() }.is_some(), "{nth} {redo}");
            n.settle();
        };
        for nth in (0..2 * CUTS.len()).rev() {
            (0..2).for_each(|i| turn(self, nth, i, false));
        }
        self.same(&whole, "undone");
        for nth in 0..2 * CUTS.len() {
            (0..2).rev().for_each(|i| turn(self, nth, i, true));
        }
        self.same(&cut, "redone");
    }

    fn same(&self, want: &[String], when: &str) {
        let is = look(&self.a);
        assert_eq!(is.len(), want.len());
        let wrong = is.iter().zip(want).enumerate().filter(|(_, (is, want))| is != want);
        let wrong: Vec<String> = wrong.map(|(nth, (is, want))| format!("{when} {nth}:\n  {is}\n  {want}")).collect();
        assert!(wrong.is_empty(), "{} wrong\n{}", wrong.len(), wrong.join("\n"));
    }
}

/// The places of all of these texts are more than is kept, and those of the
/// deletes of A and B are the oldest.
#[test]
fn deletes_that_touch_are_undone_after_thousands_of_others() {
    Three::new().delete_and_undo(|c| {
        for i in 0..2600 {
            let p = c.len() - 4;
            c.apply_edit(p, p, "x", C, 1e6 + i as f64 * 1e4, None);
            c.apply_edit(p, p + 1, "", C, 1e6 + i as f64 * 1e4 + 5e3, None);
        }
    });
}

#[test]
fn deletes_that_touch_are_undone_after_a_megabyte_came_and_went() {
    let text = "0123456789abcdef".repeat(1 << 14);
    Three::new().delete_and_undo(|c| {
        for i in 0..6 {
            let p = c.len() - 4;
            c.apply_edit(p, p, &text, C, 1e6 + i as f64 * 1e4, None);
            c.apply_edit(p, p + text.len(), "", C, 1e6 + i as f64 * 1e4 + 5e3, None);
        }
    });
}

/// By then the undo is forgotten and only the redo is known. The time ahead of
/// that seemed to be one when the edit stood, and the page was put back to it.
#[test]
fn an_edit_undone_before_thousands_of_others_is_redone() {
    type Act = fn(&mut Editor, usize);
    let acts: [(&str, Act); 5] = [
        ("a merge of two cells", |e, table| drop(e.table_merge_cells(table, 0, 0, 0, 1, A, 1e5))),
        ("a new line", |e, _| drop(e.apply_edit(2, 2, "\n", A, 1e5, None))),
        ("two lines made one", |e, _| drop(e.apply_edit(4, 6, "", A, 1e5, None))),
        ("bold", |e, _| drop(e.toggle_mark(1, 4, Marks::BOLD, true, A, 1e5))),
        ("a heading", |e, _| e.set_block_kind(1, 1, 1, A, 1e5)),
    ];
    for (what, act) in acts {
        let (mut a, mut b, mut server) = (Editor::new(), Editor::new(), CollabServer::new());
        a.load("one\ntwo\n#far away", 7);
        b.load("one\ntwo\n#far away", 7);
        let table = units("(one)(two)");
        a.insert_table(table, 2, 2, A, 0.0);
        a.clear_history();
        act(&mut a, table);
        // Of the lines ahead of the one that is typed in.
        let above = |e: &Editor| look(e).swap_remove(0);
        let made = above(&a);
        sync(&mut a, &mut server);
        a.undo();
        sync(&mut a, &mut server);
        sync(&mut b, &mut server);
        for i in 0..4200 {
            let end = b.len() - 1;
            b.apply_edit(end, end, "x", B, 2e5 + i as f64 * 1e4, None);
            if i % 40 == 0 {
                sync(&mut b, &mut server);
            }
        }
        sync(&mut b, &mut server);
        sync(&mut a, &mut server);
        a.redo();
        assert_eq!(above(&a), made, "{what}");
        a.undo();
        a.redo();
        assert_eq!(above(&a), made, "{what} once more");
    }
}
