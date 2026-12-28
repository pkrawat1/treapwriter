//! An image is a line of text, `![alt](address =WxH)`, but one thing to the
//! user. Someone deletes it while someone else fills in its address, its alt
//! text or its size: nothing of it is left.

use proptest::prelude::*;
use treapwriter_core::{AuthorId, CollabServer, Editor};

const A: AuthorId = 1;
const B: AuthorId = 2;
const DOC: &str = "one\n![shot](tpw-upload:1abc =10x20)\ntwo";

struct Pair {
    server: CollabServer,
    a: Editor,
    b: Editor,
}

impl Pair {
    fn new() -> Pair {
        let mut n = Pair {
            server: CollabServer::new(),
            a: Editor::new(),
            b: Editor::new(),
        };
        n.a.load(DOC, 0);
        n.b.load(DOC, 0);
        n
    }

    fn sync(&mut self, a: bool) {
        let e = if a { &mut self.a } else { &mut self.b };
        for batch in self.server.changes_since(e.collab_version()) {
            e.collab_receive(batch.clone(), false, &[]);
        }
        if let Some(s) = e.collab_sendable() {
            self.server.try_receive(s.version, s.batch.clone()).unwrap();
            e.collab_receive(s.batch, true, &[]);
        }
    }

    fn settle(&mut self, a_first: bool) -> String {
        for a in [a_first, !a_first, a_first] {
            self.sync(a);
        }
        assert_eq!(self.a.doc_hash(), self.b.doc_hash());
        let blocks = self.a.blocks(0, self.a.block_count());
        blocks.iter().map(|b| b.text.clone()).collect::<Vec<_>>().join("|")
    }
}

fn find(e: &Editor, text: &str) -> (usize, usize) {
    let len = text.encode_utf16().count();
    let from = (0..e.len()).find(|&p| e.text(p, p + len) == text).unwrap();
    (from, from + len)
}

fn swap(e: &mut Editor, from: &str, to: &str, author: AuthorId) {
    let (at, end) = find(e, from);
    e.apply_edit(at, end, to, author, 1.0, None);
}

#[test]
fn nothing_filled_into_an_image_outlives_it() {
    let edits = [("tpw-upload:1abc", "https://x.y/a.png"), ("shot", "My cat"), ("=10x20", "=5x10"), ("20)", "200)")];
    let deletes = [
        ("![shot](tpw-upload:1abc =10x20)", "one||two"),
        ("\u{fdd0}![shot](tpw-upload:1abc =10x20)\u{fdd1}", "one|two"),
        ("e\u{fdd1}\u{fdd0}![shot](tpw-upload:1abc =10x20)\u{fdd1}\u{fdd0}t", "onwo"),
    ];
    for (from, to) in edits {
        for (gone, left) in deletes {
            for a_first in [true, false] {
                let what = format!("{to:?} into {gone:?}, a first {a_first}");
                let mut n = Pair::new();
                swap(&mut n.a, from, to, A);
                swap(&mut n.b, gone, "", B);
                assert_eq!(n.settle(a_first), left, "{what}");
                // It comes back as whoever deleted it saw it.
                n.b.undo();
                assert_eq!(n.settle(a_first), DOC.replace('\n', "|"), "{what}");
            }
        }
    }
}

/// The delete and its undo arrive one after the other, over an edit of the
/// image that has not been sent.
#[test]
fn an_image_deleted_and_brought_back_beside_an_edit_of_it_is_whole() {
    let edits = [("tpw-upload:1abc", "https://x.y/a.png"), ("shot", "My cat"), ("=10x20", "=5x10")];
    let deletes = ["![shot](tpw-upload:1abc =10x20)", "\u{fdd0}![shot](tpw-upload:1abc =10x20)\u{fdd1}"];
    for (from, to) in edits {
        for (gone, apart) in deletes.iter().flat_map(|d| [(d, true), (d, false)]) {
            let what = format!("{to:?} into {gone:?}, sent apart {apart}");
            let mut n = Pair::new();
            swap(&mut n.a, from, to, A);
            swap(&mut n.b, gone, "", B);
            // Sent together the two would cancel out, but for what is between.
            n.b.begin_untracked();
            swap(&mut n.b, "two", "2", B);
            n.b.end_untracked();
            if apart {
                n.sync(false);
            }
            n.b.undo();
            n.sync(false);
            let left = DOC.replace('\n', "|").replace("two", "2");
            assert_eq!(n.settle(true), left, "{what}");
            // What the edit replaced is there already.
            n.a.undo();
            assert_eq!(n.settle(true), left, "{what}, undone");
        }
    }
}

/// Both bring the image back, and one goes on editing the copy that gives way.
#[test]
fn an_image_both_brought_back_has_no_hole_where_one_edited_it() {
    let edits = [("tpw-upload:1abc", "https://x.y/a.png"), ("shot", "My cat"), ("=10x20", "=5x10")];
    for (first, last) in edits.iter().flat_map(|f| edits.iter().map(move |l| (f, l))).filter(|(f, l)| f != l) {
        let what = format!("{:?}, then {:?}", first.1, last.1);
        let mut n = Pair::new();
        swap(&mut n.b, first.0, first.1, B);
        for (e, author) in [(&mut n.a, A), (&mut n.b, B)] {
            let source = image(e).unwrap().1;
            swap(e, &source, "", author);
        }
        n.settle(false);
        n.a.undo();
        n.b.undo();
        swap(&mut n.b, last.0, last.1, B);
        assert_eq!(n.settle(true), DOC.replace('\n', "|"), "{what}");
    }
}

/// Text typed inside a sentence somebody deletes is still kept.
#[test]
fn text_that_only_looks_like_part_of_an_image_is_kept() {
    let load = "see ![not an image and [this](one) here";
    for (at, kept) in [("not", "X"), ("this", "X"), ("one", "X")] {
        let mut n = Pair::new();
        n.a.load(load, 0);
        n.b.load(load, 0);
        let (p, _) = find(&n.a, at);
        n.a.apply_edit(p, p, kept, A, 1.0, None);
        swap(&mut n.b, load, "", B);
        assert_eq!(n.settle(true), kept, "{at}");
    }
}

#[derive(Clone, Debug)]
enum Op {
    /// The upload ends.
    Address,
    Alt(u8),
    Size(u8),
    /// The image, its block, or a selection around it.
    Delete(u8),
    Type(u8),
    Undo,
    Redo,
    /// Both hear of everything.
    Sync,
    /// This one hears of everything, the other only later.
    Send,
}

fn op() -> impl Strategy<Value = (bool, Op)> {
    let op = prop_oneof![
        1 => Just(Op::Address),
        2 => any::<u8>().prop_map(Op::Alt),
        2 => any::<u8>().prop_map(Op::Size),
        3 => any::<u8>().prop_map(Op::Delete),
        2 => any::<u8>().prop_map(Op::Type),
        3 => Just(Op::Undo),
        1 => Just(Op::Redo),
        2 => Just(Op::Sync),
        2 => Just(Op::Send),
    ];
    (any::<bool>(), op)
}

/// Where the first image starts and ends, and its source.
fn image(e: &Editor) -> Option<(usize, String)> {
    let blocks = e.blocks(0, e.block_count());
    let source = blocks.iter().map(|b| &b.text).find(|t| t.starts_with("!["))?;
    Some((find(e, source).0, source.clone()))
}

proptest! {
    /// Whatever two people do to an image at once, all of its source is there
    /// or nothing is.
    #[test]
    fn an_image_is_whole_or_gone(ops in prop::collection::vec(op(), 1..14)) {
        let mut n = Pair::new();
        for (a, op) in ops {
            match op {
                Op::Sync => {
                    n.settle(a);
                    continue;
                }
                Op::Send => {
                    n.sync(a);
                    continue;
                }
                _ => {}
            }
            let (e, author) = if a { (&mut n.a, A) } else { (&mut n.b, B) };
            let part = |open: &str, close: &str, to: String| {
                let (at, source) = image(e)?;
                let from = source.find(open)? + open.len();
                let end = from + source[from..].find(close)?;
                Some((at + from, at + end, to))
            };
            let edit = match op {
                Op::Address => part("](", " ", "https://x.y/a.png".into()),
                Op::Alt(n) => part("![", "]", format!("cat{n}")),
                Op::Size(n) => part(" =", ")", format!("{n}x{n}")),
                Op::Delete(n) => image(e).map(|(at, source)| {
                    let more = usize::from(n % 4);
                    let end = at + source.len();
                    (at.saturating_sub(more), (end + more).min(e.len()), String::new())
                }).filter(|(from, to, _)| {
                    // The view never deletes half a block.
                    let gone = e.text(*from, *to);
                    gone.matches('\u{fdd0}').count() == gone.matches('\u{fdd1}').count()
                }),
                Op::Type(n) => {
                    let block = usize::from(n) % e.block_count();
                    let text = &e.blocks(block, block + 1)[0].text;
                    let at = (!text.starts_with("![") && !text.is_empty()).then(|| find(e, text).0);
                    at.map(|at| (at, at, "z".into()))
                }
                Op::Undo => {
                    e.undo();
                    None
                }
                Op::Redo => {
                    e.redo();
                    None
                }
                Op::Sync | Op::Send => None,
            };
            if let Some((from, to, text)) = edit {
                e.apply_edit(from, to, &text, author, 1.0, None);
            }
        }
        let text = n.settle(true);
        // Text next to it may have joined its line meanwhile.
        let mut rest = text.clone();
        while let Some(from) = rest.find("![") {
            let end = rest[from..].find(')').filter(|end| rest[from..from + end].contains("]("));
            prop_assert!(end.is_some(), "{}", text);
            prop_assert!(!rest.contains("![]") && !rest.contains("]()"), "{}", text);
            rest.replace_range(from..=from + end.unwrap_or_default(), "");
        }
        prop_assert!(!rest.contains(['!', '[', ']', '(', ')', '=', ':']) && !rest.contains("cat"), "{}", text);
    }
}
