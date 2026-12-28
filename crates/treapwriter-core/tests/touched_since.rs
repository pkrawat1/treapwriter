//! `Editor::touched_since`: an index outside the core trusts that nothing
//! outside the reported splice changed, whatever mix of calls came between.
use proptest::prelude::*;
use treapwriter_core::editor::Editor;

const DOC: &str = "one two\nthree \u{1F600} four\nfive\n\nsix seven eight";

/// Every UTF-16 unit with the marks and valued marks on it, and with a block's
/// kind and attributes on its open token.
fn units(e: &Editor) -> Vec<(u16, String)> {
    let text: Vec<u16> = e.text(0, e.len()).encode_utf16().collect();
    let mut out = Vec::new();
    for run in e.styled_spans(0, e.len()) {
        for _ in 0..run.len {
            out.push((text[out.len()], format!("{} {:?}", run.marks, run.attrs)));
        }
    }
    assert_eq!(out.len(), text.len());
    for block in e.blocks(0, e.block_count()) {
        out[block.pos - 1].1 = format!("{} {:?}", block.kind, block.attrs);
    }
    out
}

#[derive(Clone, Debug)]
enum Op {
    Replace(usize, usize, &'static str),
    Comment(usize, usize, bool),
    /// A suggested join on the blocks of a range, set or taken off.
    Suggest(usize, usize, bool),
    /// The same from the peer.
    PeerSuggest(usize, bool),
    /// A mark and a block kind, from here or from the peer.
    Bold(usize, usize, bool, bool),
    Kind(usize, usize, u8, bool),
    Table(usize),
    Undo,
    Redo,
    Peer(usize, usize, &'static str),
}

fn op() -> impl Strategy<Value = Op> {
    let text = prop::sample::select(vec!["", "x", "a\nb", "\u{1F680}", "long text"]);
    prop_oneof![
        4 => (0..60usize, 0..12usize, text.clone()).prop_map(|(a, n, t)| Op::Replace(a, n, t)),
        2 => (0..60usize, 1..20usize, any::<bool>()).prop_map(|(a, n, on)| Op::Comment(a, n, on)),
        2 => (0..60usize, 0..20usize, any::<bool>()).prop_map(|(a, n, on)| Op::Suggest(a, n, on)),
        1 => (0..60usize, any::<bool>()).prop_map(|(a, on)| Op::PeerSuggest(a, on)),
        2 => (0..60usize, 1..20usize, any::<bool>(), any::<bool>()).prop_map(|(a, n, on, peer)| Op::Bold(a, n, on, peer)),
        2 => (0..60usize, 0..20usize, 0..3u8, any::<bool>()).prop_map(|(a, n, k, peer)| Op::Kind(a, n, k, peer)),
        1 => (0..60usize).prop_map(Op::Table),
        2 => Just(Op::Undo),
        1 => Just(Op::Redo),
        2 => (0..60usize, 0..12usize, text).prop_map(|(a, n, t)| Op::Peer(a, n, t)),
    ]
}

fn exchange(a: &mut Editor, b: &mut Editor) {
    // `a` is confirmed first, as a hub that received its batch first does.
    if let Some(s) = a.collab_sendable() {
        a.collab_receive(s.batch.clone(), true, &[]);
        b.collab_receive(s.batch, false, &[]);
    }
    if let Some(s) = b.collab_sendable() {
        b.collab_receive(s.batch.clone(), true, &[]);
        a.collab_receive(s.batch, false, &[]);
    }
}

proptest! {
    #[test]
    fn nothing_outside_the_splice_changes(ops in prop::collection::vec(op(), 1..24), ask in 1..4usize) {
        let mut e = Editor::new();
        e.load(DOC, 1);
        let mut peer = Editor::new();
        peer.load(DOC, 1);
        let (mut seq, first) = e.touched_since(0);
        prop_assert_eq!(first, None);
        let mut before = units(&e);
        for (i, op) in ops.iter().enumerate() {
            let t = i as f64 * 1000.0;
            let clamp = |p: usize, e: &Editor| p.min(e.len());
            match op {
                Op::Replace(a, n, s) => {
                    let (from, to) = (clamp(*a, &e), clamp(a + n, &e));
                    e.apply_edit(from, to, s, 1, t, None);
                }
                Op::Comment(a, n, on) => {
                    let (from, to) = (clamp(*a, &e), clamp(a + n, &e));
                    e.set_mark_attr(from, to, "comment", on.then_some("c1"), 1, t);
                }
                Op::Suggest(a, n, on) => {
                    let (from, to) = (clamp(*a, &e), clamp(a + n, &e));
                    e.set_block_attr(from, to, "join", on.then_some("s1:1:0"), 1, t);
                }
                Op::PeerSuggest(a, on) => {
                    let at = clamp(*a, &peer);
                    peer.set_block_attr(at, at, "split", on.then_some("s2:2:0"), 2, t);
                    exchange(&mut e, &mut peer);
                }
                Op::Bold(a, n, on, theirs) => {
                    let who = if *theirs { &mut peer } else { &mut e };
                    let (from, to) = (clamp(*a, who), clamp(a + n, who));
                    who.toggle_mark(from, to, 1, *on, 1, t);
                    exchange(&mut e, &mut peer);
                }
                Op::Kind(a, n, kind, theirs) => {
                    let who = if *theirs { &mut peer } else { &mut e };
                    let (from, to) = (clamp(*a, who), clamp(a + n, who));
                    who.set_block_kind(from, to, *kind, 1, t);
                    exchange(&mut e, &mut peer);
                }
                Op::Table(a) => {
                    e.insert_table(clamp(*a, &e), 2, 2, 1, t);
                }
                Op::Undo => {
                    e.undo();
                }
                Op::Redo => {
                    e.redo();
                }
                Op::Peer(a, n, s) => {
                    let (from, to) = (clamp(*a, &peer), clamp(a + n, &peer));
                    peer.apply_edit(from, to, s, 2, t, None);
                    exchange(&mut e, &mut peer);
                }
            }
            if i % ask != 0 {
                continue;
            }
            let (now, splice) = e.touched_since(seq);
            let (from, old_len, new_len) = splice.expect("asked recently");
            let after = units(&e);
            prop_assert_eq!(&before[..from], &after[..from]);
            prop_assert_eq!(&before[from + old_len..], &after[from + new_len..]);
            seq = now;
            before = after;
        }
    }
}

#[test]
fn typing_reports_the_typed_text_and_a_load_forgets_the_rest() {
    let mut e = Editor::new();
    e.load(DOC, 1);
    let (seq, _) = e.touched_since(0);
    e.apply_edit(3, 3, "ab", 1, 0.0, None);
    let (seq, splice) = e.touched_since(seq);
    assert_eq!(splice, Some((3, 0, 2)));
    e.load(DOC, 1);
    assert_eq!(e.touched_since(seq).1, None);
}

#[test]
fn a_block_attribute_names_the_open_token_of_its_block() {
    let mut e = Editor::new();
    e.load(DOC, 1);
    let second = e.blocks(1, 2)[0].pos;
    let (seq, _) = e.touched_since(0);
    e.set_block_attr(second, second, "join", Some("s1:1:0"), 1, 0.0);
    let (seq, splice) = e.touched_since(seq);
    assert_eq!(splice, Some((second - 1, 1, 1)));
    // Setting what is already there changes nothing.
    e.set_block_attr(second, second, "join", Some("s1:1:0"), 1, 0.0);
    let (seq, splice) = e.touched_since(seq);
    assert_eq!(splice, Some((0, 0, 0)));
    e.undo();
    assert_eq!(e.touched_since(seq).1, Some((second - 1, 1, 1)));
}
