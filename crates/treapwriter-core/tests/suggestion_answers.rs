//! Two people answer the same suggestion at once: one accepts it, the other
//! rejects it. The first answer to reach the server stands.

use treapwriter_core::{AuthorId, CollabServer, Editor};

const A: AuthorId = 1;
const B: AuthorId = 2;

struct Pair {
    server: CollabServer,
    a: Editor,
    b: Editor,
}

impl Pair {
    /// Both have `text`, in which `[-old-]` is suggested to go and `[+new+]`
    /// to take its place, the first pair as suggestion s0, the next as s1.
    fn new(text: &str) -> Pair {
        let mut plain = String::new();
        let mut marks: Vec<(usize, usize, &str, String)> = Vec::new();
        let (mut dels, mut inss) = (0, 0);
        let mut rest = text;
        while let Some(at) = rest.find('[') {
            plain.push_str(&rest[..at]);
            let end = rest.find(']').unwrap();
            let from = plain.len();
            plain.push_str(&rest[at + 2..end - 1]);
            let (key, n) = if &rest[at + 1..at + 2] == "-" {
                ("del", &mut dels)
            } else {
                ("ins", &mut inss)
            };
            marks.push((from, plain.len(), key, format!("s{n}:9:k")));
            *n += 1;
            rest = &rest[end + 1..];
        }
        plain.push_str(rest);
        let mut pair = Pair {
            server: CollabServer::new(),
            a: Editor::new(),
            b: Editor::new(),
        };
        for e in [&mut pair.a, &mut pair.b] {
            e.load(&plain, 0);
            // The first block's open token comes before its text.
            for (from, to, key, value) in &marks {
                e.set_mark_attr(from + 1, to + 1, key, Some(value), 9, 0.0);
            }
            e.clear_history();
            e.collab_join(0);
        }
        pair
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

    fn settle(&mut self, a_first: bool) {
        for a in [a_first, !a_first, a_first] {
            self.sync(a);
        }
        // Who hears of an undo may have to put a table right, which the other is
        // to hear of then. That has to come to an end.
        for _ in 0..4 {
            self.sync(!a_first);
            self.sync(a_first);
        }
        assert_eq!(self.a.doc_hash(), self.b.doc_hash());
    }
}

/// The runs of text, each with its `ins` and `del` values.
fn runs(e: &Editor) -> Vec<(usize, usize, [Option<String>; 2])> {
    let mut at = 1;
    let spans = e.styled_spans(1, e.len() - 1).into_iter().map(|run| {
        at += run.len;
        let of = |key: &str| run.attrs.as_ref().and_then(|a| a.get(key).cloned());
        (at - run.len, at, [of("ins"), of("del")])
    });
    let mut out: Vec<(usize, usize, [Option<String>; 2])> = Vec::new();
    for (from, to, of) in spans {
        match out.last_mut() {
            Some((_, end, before)) if *before == of => *end = to,
            _ => out.push((from, to, of)),
        }
    }
    out
}

/// The one line of text, with the suggestions as `Pair::new` takes them.
fn dump(e: &Editor) -> String {
    let runs = runs(e).into_iter().map(|(from, to, of)| {
        let text = e.text_content(from, to);
        match of {
            [Some(_), _] => format!("[+{text}+]"),
            [_, Some(_)] => format!("[-{text}-]"),
            _ => text,
        }
    });
    runs.collect()
}

/// Accept or reject `ids` in one undo group, as the web view does.
fn answer(e: &mut Editor, ids: &[&str], accept: bool, author: AuthorId) {
    e.begin_undo_group();
    for id in ids {
        e.note_answer(id, accept);
    }
    let of = |v: &Option<String>| v.as_ref().is_some_and(|v| ids.contains(&v.split(':').next().unwrap()));
    for (from, to, [ins, del]) in runs(e).into_iter().rev() {
        let (ins, del) = (of(&ins), of(&del));
        if if accept { del } else { ins } {
            e.apply_edit(from, to, "", author, 1.0, None);
        } else if ins || del {
            let key = if ins { "ins" } else { "del" };
            e.set_mark_attr(from, to, key, None, author, 1.0);
        }
    }
    e.end_undo_group();
}

const WORLD: &str = "hello [-world-][+you+].";

#[test]
fn the_first_of_two_opposite_answers_stands_and_the_other_leaves_no_trace() {
    for a_accepts in [true, false] {
        for a_first in [true, false] {
            let mut n = Pair::new(WORLD);
            answer(&mut n.a, &["s0"], a_accepts, A);
            answer(&mut n.b, &["s0"], !a_accepts, B);
            n.settle(a_first);
            let accepted = a_accepts == a_first;
            let what = format!("a accepts {a_accepts}, a first {a_first}");
            let expect = if accepted { "hello you." } else { "hello world." };
            assert_eq!(dump(&n.a), expect, "{what}");
            let (winner, loser) = if a_first { (&mut n.a, &n.b) } else { (&mut n.b, &n.a) };
            assert!(!loser.can_undo() && !loser.can_redo(), "{what}");
            winner.undo();
            n.settle(a_first);
            assert_eq!(dump(&n.a), WORLD, "{what}");
        }
    }
}

#[test]
fn what_was_typed_after_an_answer_that_gives_way_is_kept() {
    let mut n = Pair::new(WORLD);
    n.b.apply_edit(1, 1, "oh ", B, 0.5, None);
    answer(&mut n.b, &["s0"], true, B);
    let end = n.b.len() - 1;
    n.b.apply_edit(end, end, " bye", B, 5000.0, None);
    n.b.undo();
    answer(&mut n.a, &["s0"], false, A);
    let caret = n.b.len() - 1;
    n.sync(true);
    let batch = n.server.changes_since(n.b.collab_version())[0].clone();
    assert_eq!(n.b.collab_receive(batch, false, &[1, caret]), [1, n.b.len() - 1]);
    n.settle(true);
    assert_eq!(dump(&n.a), "oh hello world.");
    n.b.redo();
    n.settle(true);
    assert_eq!(dump(&n.a), "oh hello world. bye");
    n.b.undo();
    n.b.undo();
    n.settle(true);
    assert_eq!(dump(&n.a), "hello world.");
    assert!(!n.b.can_undo());
}

#[test]
fn an_answer_to_many_gives_way_whole_and_says_which_nobody_else_answered() {
    let two = "[-a-][+b+] and [-c-][+d+]";
    let mut n = Pair::new(two);
    answer(&mut n.b, &["s0", "s1"], true, B);
    answer(&mut n.a, &["s1"], false, A);
    n.settle(true);
    assert_eq!(dump(&n.b), "[-a-][+b+] and c");
    let left = n.b.take_unanswered();
    assert_eq!(left.len(), 1);
    assert!(left[0].suggestion == "s0" && left[0].accept);
    assert!(n.b.take_unanswered().is_empty());
}

#[test]
fn the_same_answer_twice_or_one_already_sent_does_not_give_way() {
    let mut n = Pair::new(WORLD);
    answer(&mut n.a, &["s0"], true, A);
    answer(&mut n.b, &["s0"], true, B);
    n.settle(true);
    assert_eq!(dump(&n.a), "hello you.");
    n.a.undo();
    n.settle(true);
    assert_eq!(dump(&n.a), WORLD);
    answer(&mut n.b, &["s0"], false, B);
    n.settle(false);
    assert_eq!(dump(&n.a), "hello world.");
}

/// A third person's batch came between ours and the opposite answer, so ours
/// was already rebased once.
#[test]
fn an_answer_rebased_over_other_edits_still_gives_way() {
    for at in [1, 9, 14, 16] {
        let mut n = Pair::new(WORLD);
        answer(&mut n.b, &["s0"], true, B);
        n.a.apply_edit(at, at, "X", 3, 0.5, None);
        n.sync(true);
        for batch in n.server.changes_since(n.b.collab_version()) {
            n.b.collab_receive(batch.clone(), false, &[]);
        }
        answer(&mut n.a, &["s0"], false, A);
        n.settle(true);
        let text = dump(&n.a);
        assert!(text.replace('X', "").starts_with("hello world"), "{at}: {text}");
        assert!(!n.b.can_undo(), "{at}");
    }
}

#[test]
fn a_mark_that_moves_to_another_block_answers_nothing() {
    let mut n = Pair::new("one\ntwo\nthree");
    let at = |e: &Editor, line: usize| e.blocks(line, line + 1)[0].pos;
    for e in [&mut n.a, &mut n.b] {
        let two = at(e, 1);
        e.set_block_attr(two, two, "split", Some("s9:9:k"), 9, 0.0);
        e.clear_history();
        e.collab_join(0);
    }
    // One rejects the suggested line break while the other puts a line in
    // front of it, which takes the mark along.
    let two = at(&n.b, 1);
    n.b.begin_undo_group();
    n.b.note_answer("s9", false);
    n.b.apply_edit(two - 2, two, "", B, 1.0, None);
    n.b.end_undo_group();
    let (two, three) = (at(&n.a, 1), at(&n.a, 2));
    n.a.set_block_attr(three, three, "split", Some("s9:9:k"), A, 1.0);
    n.a.set_block_attr(two, two, "split", None, A, 1.0);
    n.sync(true);
    n.sync(false);
    n.sync(true);
    assert_eq!(n.b.doc_hash(), n.a.doc_hash());
    assert_eq!(n.b.take_unanswered(), vec![]);
    let texts = n.a.blocks(0, n.a.block_count());
    let texts: Vec<_> = texts.iter().map(|b| b.text.as_str()).collect();
    assert_eq!(texts, ["onetwo", "three"], "the rejection was not taken back");
}

/// One edit of someone's, picked by three numbers.
fn edit(e: &mut Editor, (kind, x, y): (u8, usize, usize), author: AuthorId) {
    let len = e.len();
    let (mut from, mut to) = (x % (len + 1), y % (len + 1));
    if from > to {
        std::mem::swap(&mut from, &mut to);
    }
    let t = 1.0;
    match kind {
        0 => drop(e.apply_edit(from, from, "x", author, t, None)),
        1 => drop(e.apply_edit(from, from, "y\nz", author, t, None)),
        2 | 3 => drop(e.apply_edit(from, to, "", author, t, None)),
        4 => drop(e.insert_table(from, 1 + x % 2, 1 + y % 2, author, t)),
        5 => drop(e.table_insert_row(from, 0, y % 2 == 0, author, t)),
        6 => drop(e.table_delete_row(from, y % 2, author, t)),
        7 | 8 => drop(e.undo()),
        _ => drop(e.redo()),
    }
}

/// What `edit` takes, `n` of them at most.
fn edits(kinds: std::ops::Range<u8>, n: usize) -> impl proptest::strategy::Strategy<Value = Vec<(u8, usize, usize)>> {
    proptest::collection::vec((kinds, 0usize..99, 0usize..99), 0..=n)
}

/// Accept or reject suggestion `f1`, which made text bold and red that was
/// blue and turned its block into a heading, as the web view does.
fn answer_format(e: &mut Editor, accept: bool, author: AuthorId) {
    e.begin_undo_group();
    e.note_answer("f1", accept);
    if !accept {
        e.toggle_mark(1, 4, 1, false, author, 0.0);
        e.set_mark_attr(1, 4, "color", Some("blue"), author, 0.0);
        e.set_block_kind(1, 1, 0, author, 0.0);
    }
    e.set_mark_attr(1, 4, "was-bold", None, author, 0.0);
    e.set_mark_attr(1, 4, "was-color", None, author, 0.0);
    e.set_block_attr(1, 1, "was-kind", None, author, 0.0);
    e.end_undo_group();
}

/// The marks and valued marks of the first character and the kind of its block.
fn look(e: &Editor) -> String {
    let run = &e.styled_spans(1, 2)[0];
    let block = &e.blocks(0, 1)[0];
    format!("{} {:?} {} {:?}", run.marks, run.attrs, block.kind, block.attrs)
}

/// `redone`: A's answer is the redo of one that came to the server before, as did
/// its undo.
fn opposite_answers_to_a_format(redone: bool) {
    for (a_first, a_accepts) in [(true, true), (true, false), (false, true), (false, false)] {
        let mut pair = Pair::new("one two");
        for e in [&mut pair.a, &mut pair.b] {
            e.toggle_mark(1, 4, 1, true, 9, 0.0);
            e.set_mark_attr(1, 4, "color", Some("red"), 9, 0.0);
            e.set_block_kind(1, 1, 1, 9, 0.0);
            e.set_mark_attr(1, 4, "was-bold", Some("f1:9:k"), 9, 0.0);
            e.set_mark_attr(1, 4, "was-color", Some("f1:9:k:blue"), 9, 0.0);
            e.set_block_attr(1, 1, "was-kind", Some("f1:9:k:0"), 9, 0.0);
            e.clear_history();
            e.collab_join(0);
        }
        let mut alone = [Editor::new(), Editor::new()];
        for (i, e) in alone.iter_mut().enumerate() {
            e.load_snapshot(&pair.a.snapshot().unwrap()).unwrap();
            answer_format(e, i == 0, A);
        }
        answer_format(&mut pair.a, a_accepts, A);
        if redone {
            pair.settle(true);
            pair.a.undo().unwrap();
            pair.settle(true);
            pair.a.redo().unwrap();
        }
        answer_format(&mut pair.b, !a_accepts, B);
        pair.settle(a_first);
        let accepted = a_first == a_accepts;
        assert_eq!(look(&pair.a), look(&alone[usize::from(!accepted)]), "{a_first} {a_accepts}");
        assert_eq!(look(&pair.b), look(&pair.a));
        // Whoever came second has nothing left to undo.
        let late = if a_first { &mut pair.b } else { &mut pair.a };
        assert!(late.undo().is_none());
    }
}

#[test]
fn the_first_of_two_opposite_answers_to_a_format_stands() {
    opposite_answers_to_a_format(false);
}

#[test]
fn an_answer_to_a_format_that_was_undone_and_redone_gives_way_too() {
    opposite_answers_to_a_format(true);
}

/// One person goes on changing a format in the suggestion that is there while
/// another puts back what was before it. The new format may win, but not
/// without the record that makes it one somebody can still reject.
#[test]
fn a_format_changed_again_keeps_its_record_when_a_peer_takes_it_off() {
    for a_first in [true, false] {
        let mut pair = Pair::new("one two");
        let put = |e: &mut Editor, color: Option<&str>, align: Option<&str>, record: Option<&str>, author| {
            e.set_mark_attr(1, 4, "color", color, author, 0.0);
            e.set_mark_attr(1, 4, "was-color", record, author, 0.0);
            e.set_block_attr(1, 1, "align", align, author, 0.0);
            e.set_block_attr(1, 1, "was-align", record, author, 0.0);
        };
        for e in [&mut pair.a, &mut pair.b] {
            put(e, Some("red"), Some("center"), Some("f1:1:k"), A);
            e.clear_history();
            e.collab_join(0);
        }
        put(&mut pair.a, Some("blue"), Some("right"), Some("f1:1:k"), A);
        put(&mut pair.b, None, None, None, B);
        pair.settle(a_first);
        let run = &pair.a.styled_spans(1, 2)[0];
        let block = &pair.a.blocks(0, 1)[0];
        for (attrs, key) in [(run.attrs.as_deref(), "color"), (Some(&block.attrs), "align")] {
            let has = |key: &str| attrs.is_some_and(|a| a.contains_key(key));
            assert_eq!(has(key), !a_first, "{key}, a first: {a_first}");
            assert_eq!(has(&format!("was-{key}")), has(key), "{key}, a first: {a_first}");
        }
    }
}

/// Someone answers a suggested format while another person gives the text yet
/// another one. That was not there to be answered.
#[test]
fn a_format_changed_again_is_not_answered_by_who_had_not_seen_it() {
    for (id, accept) in [("f1", true), ("f1", false), ("f2", true), ("f2", false)] {
        let mut pair = Pair::new("one two");
        let record = |id: &str| format!("{id}:1:k");
        for e in [&mut pair.a, &mut pair.b] {
            e.set_mark_attr(1, 4, "color", Some("red"), A, 0.0);
            e.set_mark_attr(1, 4, "was-color", Some(&record("f1")), A, 0.0);
            e.set_block_attr(1, 1, "align", Some("center"), A, 0.0);
            e.set_block_attr(1, 1, "was-align", Some(&record("f1")), A, 0.0);
            e.clear_history();
            e.collab_join(0);
        }
        pair.a.set_block_attr(1, 1, "align", Some("right"), A, 1.0);
        pair.a.set_block_attr(1, 1, "was-align", Some(&record(id)), A, 1.0);
        let b = &mut pair.b;
        b.begin_undo_group();
        b.note_answer("f1", accept);
        if !accept {
            b.set_mark_attr(1, 4, "color", None, B, 1.0);
            b.set_block_attr(1, 1, "align", None, B, 1.0);
        }
        b.set_mark_attr(1, 4, "was-color", None, B, 1.0);
        b.set_block_attr(1, 1, "was-align", None, B, 1.0);
        b.end_undo_group();
        pair.settle(true);
        let attrs = &pair.a.blocks(0, 1)[0].attrs;
        assert_eq!(attrs.get("align").map(String::as_str), Some("right"), "{id} {accept}");
        assert_eq!(attrs.get("was-align"), Some(&record(id)), "{id} {accept}");
        // The rest of the suggestion is still there to answer.
        let left = treapwriter_core::Answer { suggestion: "f1".into(), accept };
        assert_eq!(pair.b.take_unanswered(), if id == "f1" { vec![] } else { vec![left] });
    }
}

proptest::proptest! {
    /// An answer done again, with more to redo, gives way like any other,
    /// also when what it takes back has to be put right around a table.
    #[test]
    fn an_answer_gives_way_from_over_steps_to_redo(
        table in 0usize..99,
        with in edits(0..7, 2),
        after in edits(0..7, 3),
        theirs in edits(0..7, 3),
        last in edits(7..10, 2),
    ) {
        let mut n = Pair::new("hello [-world-][+you+].\ntwo\nthree");
        edit(&mut n.a, (4, table, 1), A);
        n.settle(true);
        n.b.begin_undo_group();
        answer(&mut n.b, &["s0"], true, B);
        for &op in &with {
            edit(&mut n.b, op, B);
        }
        n.b.end_undo_group();
        for &op in &after {
            edit(&mut n.b, op, B);
        }
        for _ in 0..=after.len() {
            n.b.undo();
        }
        for &op in &theirs {
            edit(&mut n.a, op, A);
        }
        n.sync(true);
        for batch in n.server.changes_since(n.b.collab_version()) {
            n.b.collab_receive(batch.clone(), false, &[]);
        }
        n.b.redo();
        for &op in &last {
            edit(&mut n.b, op, B);
        }
        answer(&mut n.a, &["s0"], false, A);
        n.settle(true);
        while n.b.can_redo() {
            n.b.redo();
        }
        while n.b.can_undo() {
            n.b.undo();
        }
        n.settle(false);
        proptest::prop_assert_eq!(n.a.doc_hash(), n.b.doc_hash());
        proptest::prop_assert!(n.b.tables_valid());
    }
}

/// A format given to all of a long text that had it here and there is thousands
/// of steps, and so is the answer to it: more than an editor remembers one by
/// one.
#[test]
fn an_answer_to_the_format_of_a_long_text_is_undone_and_redone_in_time() {
    let lines: Vec<String> = (0..400)
        .map(|i| format!("Line {i:03} of a text that is long enough to wrap on a page of the usual width."))
        .collect();
    let mut pair = Pair::new(&lines.join("\n"));
    let lines = pair.a.blocks(0, pair.a.block_count());
    let pieces: Vec<(usize, usize)> = (lines.iter().map(|b| b.pos))
        .flat_map(|at| [(at, at + 4), (at + 10, at + 20), (at + 30, at + 40), (at + 50, at + 60)])
        .collect();
    let start = std::time::Instant::now();
    pair.a.begin_undo_group();
    for &(from, to) in &pieces {
        pair.a.toggle_mark(from, to, 1, true, A, 1.0);
        pair.a.set_mark_attr(from, to, "was-bold", Some("f1:1:k"), A, 1.0);
    }
    pair.a.end_undo_group();
    let suggested = settled(&mut pair);
    pair.b.begin_undo_group();
    pair.b.note_answer("f1", false);
    for &(from, to) in &pieces {
        pair.b.toggle_mark(from, to, 1, false, B, 2.0);
        pair.b.set_mark_attr(from, to, "was-bold", None, B, 2.0);
    }
    pair.b.end_undo_group();
    let rejected = settled(&mut pair);
    assert!(pair.b.undo().is_some());
    assert_eq!(settled(&mut pair), suggested);
    assert!(pair.b.redo().is_some());
    assert_eq!(settled(&mut pair), rejected);
    let took = start.elapsed();
    assert!(took.as_secs() < 30, "took {took:?}");
}

/// The hash both have once they have heard of each other's edits.
fn settled(pair: &mut Pair) -> u64 {
    pair.settle(true);
    assert_eq!(pair.a.doc_hash(), pair.b.doc_hash());
    pair.a.doc_hash()
}
