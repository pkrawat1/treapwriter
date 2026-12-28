//! Malformed remote batches: `try_collab_receive` must never panic, must
//! leave the editor untouched when it refuses a batch, and must leave a
//! usable editor when it accepts one.

use proptest::prelude::*;
use treapwriter_core::names::{By, Named, Stood};
use treapwriter_core::{Batch, ChangeSet, Editor, Section, Step};

const OPEN: char = '\u{FDD0}';
const CLOSE: char = '\u{FDD1}';

fn ch() -> impl Strategy<Value = char> {
    prop_oneof![
        Just('a'),
        Just('é'),
        Just('😀'),
        Just('\n'),
        Just(OPEN),
        Just(CLOSE),
    ]
}

fn text(max: usize) -> impl Strategy<Value = String> {
    prop::collection::vec(ch(), 0..max).prop_map(|v| v.into_iter().collect())
}

/// A raw section with free lengths: most such steps are nonsense.
fn section() -> impl Strategy<Value = Section> {
    prop_oneof![
        (0usize..40).prop_map(Section::Retain),
        (
            text(4),
            text(4),
            0usize..8,
            0usize..8,
            prop::option::of(prop::collection::vec((0usize..5, 0u16..3), 0..3)),
        )
            .prop_map(|(insert, deleted, il, dl, spans)| Section::Replace {
                ins_len_u16: if il < 6 { insert.encode_utf16().count() } else { il },
                insert,
                del_len_u16: if dl < 6 { deleted.encode_utf16().count() } else { dl },
                deleted,
                deleted_spans: vec![],
                insert_spans: spans,
            }),
    ]
}

/// Either a free-form step or, via `Fit`, a replace that spans the doc
/// exactly and deletes its real text, so it reaches the deeper checks.
#[derive(Clone, Debug)]
enum G {
    Raw(Step),
    Fit(f64, f64, String),
}

fn garbage() -> impl Strategy<Value = G> {
    prop_oneof![
        prop::collection::vec(section(), 0..4)
            .prop_map(|sections| G::Raw(Step::Replace(sections.into()))),
        (0usize..40, 0usize..40, any::<u8>(), any::<bool>(), 0usize..40).prop_map(
            |(from, to, mark, on, p)| G::Raw(Step::Mark {
                from,
                to,
                mark,
                on,
                prev: vec![(p, false)],
            })
        ),
        (0usize..40, 0u8..20, 0u8..20).prop_map(|(open_pos, kind, prev)| G::Raw(Step::Block {
            open_pos,
            kind,
            prev
        })),
        (
            0usize..40,
            prop_oneof![Just("indent"), Just("colspan"), Just(""), Just("x y"), Just("new")],
            prop_oneof![Just(None), Just(Some("3")), Just(Some("0")), Just(Some("zz"))],
        )
            .prop_map(|(open_pos, key, value)| G::Raw(Step::BlockAttr {
                open_pos,
                key: key.into(),
                value: value.map(Into::into),
                prev: None,
            })),
        (
            0usize..40,
            0usize..40,
            prop_oneof![
                Just(Some("https://ok.example")),
                Just(Some("javascript:alert(1)")),
                Just(None)
            ],
            0usize..40,
        )
            .prop_map(|(from, to, value, p)| G::Raw(Step::MarkAttr {
                from,
                to,
                key: "link".into(),
                value: value.map(Into::into),
                prev: vec![(p, None)],
            })),
        (0.0..=1.0f64, 0.0..=1.0f64, text(5)).prop_map(|(a, b, t)| G::Fit(a, b, t)),
    ]
}

/// A replace over the doc as `e` holds it now: `e` has no unconfirmed
/// steps when this is used, so its doc is the base the batch must fit.
fn fit(e: &Editor, a: f64, b: f64, insert: &str) -> Step {
    let len = e.len();
    let at = |f: f64| ((len as f64) * f) as usize;
    let (from, to) = (at(a.min(b)), at(a.max(b)));
    let mut cs = ChangeSet::replace(len, from, to, insert);
    for s in &mut cs.sections {
        if let Section::Replace { deleted, .. } = s {
            *deleted = e.text(from, to);
        }
    }
    Step::Replace(cs)
}

fn snapshot(e: &Editor) -> (u64, usize, u64, String) {
    (
        e.doc_hash(),
        e.len(),
        e.collab_version(),
        format!("{:?}", e.collab_sendable()),
    )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 25 / 16))]

    #[test]
    fn garbage_batches_never_panic_and_refusals_change_nothing(
        init in "[a-z😀]{0,6}(\n[a-z]{0,4}){0,2}",
        table in any::<bool>(),
        local in prop::option::of((0usize..20, "[a-z]{1,3}")),
        batches in prop::collection::vec(prop::collection::vec(garbage(), 1..4), 1..5),
    ) {
        let mut e = Editor::new();
        e.load(&init, 9);
        if table {
            e.insert_table(1, 2, 2, 9, 0.0);
            e.collab_join(0);
        }
        // With local edits the batch is checked against the authority's
        // doc, not the one on screen.
        let fit_ok = local.is_none();
        if let Some((at, t)) = &local {
            e.apply_edit(*at, *at, t, 1, 0.0, None);
        }
        for batch in batches {
            let changes: Vec<Step> = batch
                .into_iter()
                .map(|g| match g {
                    G::Raw(s) => s,
                    G::Fit(a, b, t) if fit_ok => fit(&e, a, b, &t),
                    G::Fit(..) => Step::Mark { from: 0, to: 0, mark: 1, on: true, prev: vec![] },
                })
                .collect();
            let before = snapshot(&e);
            let probe = [0, 3.min(e.len())];
            match e.try_collab_receive(Batch { author: 2, changes }, false, &probe) {
                Err(_) => prop_assert_eq!(snapshot(&e), before),
                Ok(mapped) => {
                    prop_assert!(mapped.iter().all(|&p| p <= e.len()));
                    // Whatever nesting got through, the editor stays usable.
                    let _ = e.blocks(0, e.block_count());
                    let n = e.len();
                    e.apply_edit(n / 2, n / 2, "q", 1, 1.0, None);
                    e.undo();
                    let _ = e.text_content(0, e.len());
                }
            }
        }
    }
}

/// Names of deleted text, which say that a change puts it back or had deleted
/// it too.
fn names() -> impl Strategy<Value = Vec<Named>> {
    let near = 0usize..8;
    let far = prop_oneof![Just(usize::MAX), Just(usize::MAX - 2)];
    let n = || prop_oneof![9 => near.clone(), 1 => far.clone()];
    let name = (0u64..5, n(), n(), n()).prop_map(|(step, unit, at, len)| Named::new(By::Sent(step), unit, at, len));
    prop::collection::vec(name, 0..4)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(ProptestConfig::default().cases * 25 / 16))]

    /// A peer can say anything about what its text is. The document is as
    /// long and as sound as the text makes it, here and for whoever has no
    /// edits of their own, and undo goes on working.
    #[test]
    fn names_that_are_not_true_harm_no_document(
        init in "[a-z😀]{1,8}(\n[a-z😀]{0,4}){0,2}",
        local in prop::collection::vec((any::<bool>(), 0.0..=1.0f64, 0.0..=1.0f64), 1..5),
        batches in prop::collection::vec(
            (0.0..=1.0f64, 0.0..=1.0f64, text(6), (names(), names(), names()), any::<bool>()),
            1..5,
        ),
    ) {
        let mut e = Editor::new();
        e.load(&init, 9);
        let mut peer = Editor::new();
        peer.load(&init, 9);
        let mut local = local.into_iter();
        for (a, b, t, (back, also, stood), send) in batches {
            for (undo, a, b) in local.by_ref().take(2) {
                if undo {
                    e.undo();
                } else {
                    let len = e.len() as f64;
                    let (from, to) = ((len * a.min(b)) as usize, (len * a.max(b)) as usize);
                    e.apply_edit(from, to, "", 1, 1.0, None);
                }
            }
            if let Some(out) = e.collab_sendable().filter(|_| send) {
                peer.collab_receive(out.batch.clone(), false, &[]);
                e.collab_receive(out.batch, true, &[]);
            }
            let len = peer.len() as f64;
            let (from, to) = ((len * a.min(b)) as usize, (len * a.max(b)) as usize);
            peer.apply_edit(from, to, &t, 2, 1.0, None);
            let Some(mut out) = peer.collab_sendable() else { continue };
            for step in &mut out.batch.changes {
                if let Step::Replace(cs) = step {
                    cs.names.back.clone_from(&back);
                    cs.names.also.clone_from(&also);
                    let behind =
                        |&Named { by, unit, at, len }: &Named| Stood { by, unit, at, len, past: false };
                    cs.names.stood = stood.iter().map(behind).collect();
                }
            }
            peer.collab_receive(out.batch.clone(), true, &[]);
            prop_assert!(e.try_collab_receive(out.batch, false, &[]).is_ok());
            prop_assert!(e.check_invariants() && peer.check_invariants());
        }
        while e.undo().is_some() {}
        while e.redo().is_some() {}
        prop_assert!(e.check_invariants());
        while let Some(out) = e.collab_sendable() {
            peer.collab_receive(out.batch.clone(), false, &[]);
            e.collab_receive(out.batch, true, &[]);
        }
        prop_assert_eq!(e.doc_hash(), peer.doc_hash());
    }
}

#[test]
fn a_rejected_batch_is_reported_and_an_accepted_one_still_applies() {
    let mut e = Editor::new();
    e.load("ab😀", 1);
    let bad = Batch {
        author: 2,
        changes: vec![Step::Mark { from: 3, to: 4, mark: 1, on: true, prev: vec![(1, false)] }],
    };
    let before = e.doc_hash();
    let err = e.try_collab_receive(bad.clone(), false, &[]).unwrap_err();
    assert!(err.to_string().contains("splits"), "{err}");
    assert_eq!(e.doc_hash(), before);
    assert_eq!(e.collab_version(), 0);
    // The infallible form drops it the same way.
    assert_eq!(e.collab_receive(bad, false, &[2]), vec![2]);
    assert_eq!(e.collab_version(), 0);

    let good = Batch {
        author: 2,
        changes: vec![Step::Mark { from: 1, to: 3, mark: 1, on: true, prev: vec![(2, false)] }],
    };
    e.try_collab_receive(good, false, &[]).unwrap();
    assert_eq!(e.collab_version(), 1);
    assert_eq!(e.marks_at(2), 1);
}

#[test]
fn a_batch_is_checked_against_the_authority_doc_under_local_edits() {
    let mut a = Editor::new();
    a.load("xy", 1);
    // A local insert the authority has not seen yet shifts the doc.
    a.apply_edit(1, 1, "😀😀", 1, 0.0, None);
    // Built over the authority's "xy": deletes "x" at 1..2.
    let mut cs = ChangeSet::replace(4, 1, 2, "");
    if let Section::Replace { deleted, .. } = &mut cs.sections[1] {
        *deleted = "x".into();
    }
    let batch = Batch { author: 2, changes: vec![Step::Replace(cs)] };
    a.try_collab_receive(batch, false, &[]).unwrap();
    assert_eq!(a.text_content(0, a.len()), "😀😀y");
}

/// Found by the proptest above at 3000 cases. A peer's batch that tags a
/// block ROW outside any table is refused by an editor with nothing
/// pending, which holds the kinds the batch was built on. One with pending
/// steps cannot check that, so it takes the batch and must repair the
/// stranded row at once: left in place, the next scoped repair elsewhere
/// would disagree with a full scan.
#[test]
fn a_row_tag_outside_a_table_is_refused_or_repaired_on_arrival() {
    let fresh = || {
        let mut e = Editor::new();
        e.load("", 9);
        e.insert_table(1, 2, 2, 9, 0.0);
        e.collab_join(0);
        e
    };
    // The paragraph after the 22 units of the table.
    let stray = Batch {
        author: 2,
        changes: vec![Step::Block { open_pos: 22, kind: 12, prev: 0 }],
    };
    let mut idle = fresh();
    let before = snapshot(&idle);
    assert!(idle.try_collab_receive(stray.clone(), false, &[]).is_err());
    assert_eq!(snapshot(&idle), before);

    let mut busy = fresh();
    busy.apply_edit(0, 0, "a", 1, 0.0, None);
    busy.try_collab_receive(stray, false, &[]).unwrap();
    assert!(busy.check_invariants() && busy.tables_valid());
    let n = busy.len();
    busy.apply_edit(n / 2, n / 2, "q", 1, 1.0, None);
    busy.undo();
    assert!(busy.check_invariants() && busy.tables_valid());
    assert_eq!(busy.text_content(0, busy.len()), "a");
}

/// A hundred and fifty bytes from a peer: two cells in different rows that
/// each say they are a thousand columns wide. Narrowing either alone leaves
/// as many holes, so the repair used to fill every row out to that width,
/// and whoever was typing got a document many times its size to send on.
#[test]
fn cells_a_peer_calls_a_thousand_wide_do_not_fill_the_table_with_blank_ones() {
    const CELL: u8 = 13;
    let mut a = Editor::new();
    a.load("seed\n", 0);
    let mut typing = Editor::new();
    typing.load("seed\n", 0);
    a.insert_table(1, 60, 8, 1, 1.0);
    let table = a.collab_sendable().unwrap().batch;
    typing.collab_receive(table, false, &[]);
    let n = a.block_count();
    let cells: Vec<usize> = a.blocks(0, n).iter().filter(|b| b.kind == CELL).map(|b| b.pos - 1).collect();
    let wide = |open_pos: usize| Step::BlockAttr {
        open_pos,
        key: "colspan".into(),
        value: Some("1000".into()),
        prev: None,
    };
    let steps = vec![wide(cells[0]), wide(cells[8])];
    // The one who repairs is the one with something of their own to send.
    let end = typing.len();
    typing.apply_edit(end - 1, end - 1, "typing", 2, 2.0, None);
    let before = (typing.len(), typing.block_count());
    typing.collab_receive(Batch { author: 9, changes: steps }, false, &[]);
    let pending = typing.collab_sendable().map_or(0, |s| s.batch.changes.len());
    assert!(
        typing.len() < before.0 * 4 && pending < 4096,
        "{} units and {} blocks became {} and {}, with {pending} steps to send",
        before.0,
        before.1,
        typing.len(),
        typing.block_count(),
    );
    // The merges went and the table is whole, so the document can be saved.
    assert!(typing.table_at(cells[0]).is_some_and(|g| g.is_valid()));
    assert!(typing.snapshot().is_ok());
    typing.apply_edit(1, 1, "x", 2, 3.0, None);
}

/// A key nobody knows may come from a newer page, so one is taken as it is.
/// Thousands of them on one block or one run are what no page sends: every
/// reading of the document then goes through all of them, for everybody and
/// from then on. An authority asks before it takes a batch.
#[test]
fn a_block_or_a_run_does_not_take_attributes_without_end_from_a_peer() {
    let block = |i: usize| Step::BlockAttr {
        open_pos: 0,
        key: format!("x-k{i}"),
        value: Some("v".into()),
        prev: None,
    };
    let run = |i: usize, len: usize| Step::MarkAttr {
        from: 1,
        to: len - 1,
        key: format!("later-{i}"),
        value: Some("v".into()),
        prev: vec![(len - 2, None)],
    };
    for of_block in [true, false] {
        let mut e = Editor::new();
        e.load("some words\nand more", 0);
        let len = e.len();
        let step = |i: usize| if of_block { block(i) } else { run(i, len) };
        // As an authority does: ask, and take the batch only on a yes.
        let offer = |e: &mut Editor, changes: Vec<Step>| -> bool {
            if e.check_attr_counts(&changes).is_err() {
                return false;
            }
            e.try_collab_receive(Batch { author: 9, changes }, false, &[]).expect("well formed");
            true
        };
        // What a host's own plugins might set is taken, in one batch or many.
        assert!(offer(&mut e, (0..40).map(step).collect()), "forty of a host's own");
        assert!(offer(&mut e, vec![step(40)]), "and one more");
        // The same key again is no new one.
        assert!(offer(&mut e, vec![step(40)]), "a key set twice");
        let all_at_once = offer(&mut e, (1000..1300).map(step).collect());
        assert!(!all_at_once, "three hundred more in one batch were taken (block: {of_block})");
        let taken = (2000..2400).filter(|&i| offer(&mut e, vec![step(i)])).count();
        assert!(taken < 100, "{taken} more were taken one by one (block: {of_block})");
        // Formats everybody has are not counted, and the document still takes them.
        let align = Step::BlockAttr { open_pos: 0, key: "align".into(), value: Some("center".into()), prev: None };
        let link = Step::MarkAttr { from: 1, to: 3, key: "link".into(), value: Some("https://example.com/".into()), prev: vec![(2, None)] };
        assert!(offer(&mut e, vec![align, link]), "an alignment and a link");
        assert!(e.snapshot().is_ok());
        // A batch that some log already holds applies again as it is.
        let old: Vec<Step> = (3000..3300).map(step).collect();
        e.try_collab_receive(Batch { author: 9, changes: old }, false, &[]).expect("a record of a log");
    }
}

/// The page gives each heading that a link leads to a key of its own, so
/// pasting a long document sets hundreds of them in one batch, one on each
/// block, between the edits that make those blocks.
#[test]
fn many_blocks_with_a_key_each_are_taken_at_once() {
    let mut a = Editor::new();
    a.load("first", 0);
    let mut hub = Editor::new();
    hub.load("first", 0);
    for i in 0..300 {
        let at = a.len() - 1;
        a.apply_edit(at, at, "\nheading", 1, f64::from(i), None);
        let open = a.blocks(a.block_count() - 1, a.block_count())[0].pos;
        a.set_block_attr(open, open, &format!("x-tpw-at-h{i}"), Some(""), 1, f64::from(i));
    }
    let mut batches = 0;
    while let Some(sent) = a.collab_sendable() {
        let changes = sent.batch.changes.clone();
        hub.check_attr_counts(&changes).expect("one key on each block");
        hub.try_collab_receive(sent.batch.clone(), false, &[]).expect("well formed");
        a.collab_receive(sent.batch, true, &[]);
        batches += 1;
    }
    assert!(batches > 0);
    // On one block it is still too many, however the batch comes to them.
    let open = hub.blocks(3, 4)[0].pos - 1;
    let on_one = |open_pos: usize, i: usize| Step::BlockAttr { open_pos, key: format!("x-k{i}"), value: Some("v".into()), prev: None };
    let mut changes: Vec<Step> = (0..40).map(|i| on_one(open, i)).collect();
    assert!(hub.check_attr_counts(&changes).is_ok());
    changes.extend((40..80).map(|i| on_one(open, i)));
    assert!(hub.check_attr_counts(&changes).is_err());
}

/// The page setup is on the first block, whatever that has already, and a
/// writer whose batch is refused loses what is in it.
#[test]
fn a_block_full_of_a_hosts_attributes_still_takes_the_page_setup() {
    let mut e = Editor::new();
    e.load("text", 0);
    let set = |key: String| Step::BlockAttr { open_pos: 0, key, value: Some("v".into()), prev: None };
    let changes = (0..64).map(|i| set(format!("x-k{i}"))).collect();
    e.try_collab_receive(Batch { author: 9, changes }, false, &[]).expect("well formed");
    let keys = treapwriter_core::block::attr::OF_DOCUMENT.iter().skip(1);
    let setup: Vec<Step> = keys.map(|key| set((*key).into())).collect();
    assert!(e.check_attr_counts(&setup).is_ok());
    e.try_collab_receive(Batch { author: 9, changes: setup }, false, &[]).expect("well formed");
    assert!(e.check_attr_counts(&[set("x-one-more".into())]).is_err());
}
