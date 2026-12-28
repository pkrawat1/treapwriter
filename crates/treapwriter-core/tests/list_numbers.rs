//! `lists_before` walks back from a block; this checks it against a count
//! from the start of the document.

use proptest::prelude::*;
use treapwriter_core::block::{attr, BlockKind, BULLET, ORDERED, PARAGRAPH, TASK};
use treapwriter_core::Editor;

/// Kind, indent level and start attribute of each line.
type Line = (BlockKind, usize, Option<&'static str>);

const LEVELS: usize = 9;

fn editor_of(lines: &[Line], tables: &[usize]) -> Editor {
    let mut e = Editor::new();
    e.load(&vec!["x"; lines.len()].join("\n"), 1);
    for (i, &(kind, level, start)) in lines.iter().enumerate() {
        let p = e.blocks(i, i + 1)[0].pos + 1;
        e.set_block_kind(p, p, kind, 1, 0.0);
        e.set_block_attr(p, p, attr::INDENT, Some(&level.to_string()), 1, 0.0);
        e.set_block_attr(p, p, attr::START, start, 1, 0.0);
    }
    for &at in tables {
        let i = at % e.block_count();
        let block = &e.blocks(i, i + 1)[0];
        if block.depth == 0 {
            let p = block.pos + 1;
            e.insert_table(p, 1, 2, 1, 0.0);
        }
    }
    e
}

/// The same numbering, counted forwards over `blocks(0, index)`.
fn scan(e: &Editor, index: usize, resume: u16) -> Vec<(BlockKind, usize)> {
    let mut open = [PARAGRAPH; LEVELS];
    let mut last = [0usize; LEVELS];
    for block in e.blocks(0, index) {
        if block.depth > 0 {
            continue;
        }
        if !matches!(block.kind, BULLET | ORDERED | TASK) {
            open = [PARAGRAPH; LEVELS];
            continue;
        }
        let level = block
            .attrs
            .get(attr::INDENT)
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let continued = open[level] == block.kind;
        open[level + 1..].fill(PARAGRAPH);
        open[level] = block.kind;
        if block.kind != ORDERED {
            continue;
        }
        last[level] = match block.attrs.get(attr::START).map(String::as_str) {
            Some("continue") => last[level] + 1,
            Some(n) => n.parse().unwrap(),
            None if continued => last[level] + 1,
            None => 1,
        };
    }
    let mut lists: Vec<_> = (0..LEVELS)
        .map(|l| {
            let wanted = open[l] == ORDERED || resume & (1 << l) != 0;
            (open[l], if wanted { last[l] } else { 0 })
        })
        .collect();
    while lists.last() == Some(&(PARAGRAPH, 0)) {
        lists.pop();
    }
    lists
}

fn line() -> impl Strategy<Value = Line> {
    (
        prop_oneof![
            5 => Just(ORDERED),
            1 => Just(BULLET),
            1 => Just(TASK),
            2 => Just(PARAGRAPH),
        ],
        prop_oneof![6 => Just(0usize), 2 => Just(1usize), 1 => Just(2usize)],
        prop_oneof![
            8 => Just(None),
            2 => Just(Some("continue")),
            1 => Just(Some("1")),
            1 => Just(Some("5")),
        ],
    )
}

proptest! {
    #[test]
    fn lists_before_agrees_with_a_count_from_the_start(
        lines in prop::collection::vec(line(), 1..60),
        tables in prop::collection::vec(0usize..60, 0..3),
        resume in 0u16..512,
    ) {
        let e = editor_of(&lines, &tables);
        for i in 0..=e.block_count() {
            if i < e.block_count() && e.blocks(i, i + 1)[0].depth > 0 {
                continue;
            }
            for mask in [0, resume, 511] {
                prop_assert_eq!(e.lists_before(i, mask), scan(&e, i, mask), "before {} mask {}", i, mask);
            }
        }
    }
}

// The walk reads a chunk of blocks at a time; a list, and a chain of
// continued ones, has to carry over from one chunk to the next.
#[test]
fn lists_before_follows_continued_lists_across_chunks() {
    let lines: Vec<Line> = (0..900)
        .map(|i| match i % 300 {
            0 => (ORDERED, 0, (i > 0).then_some("continue")),
            299 => (PARAGRAPH, 0, None),
            _ => (ORDERED, 0, None),
        })
        .collect();
    let e = editor_of(&lines, &[]);
    for i in [1, 255, 256, 257, 300, 301, 600, 899, 900] {
        assert_eq!(e.lists_before(i, 1), scan(&e, i, 1), "before {i}");
    }
    assert_eq!(e.lists_before(899, 0), [(ORDERED, 897)]);
}
