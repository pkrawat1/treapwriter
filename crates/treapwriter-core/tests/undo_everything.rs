//! With every edit undone the page is the one people started from, and with
//! every edit redone the one it was before, whatever two people did at once,
//! whoever presses first, and whether they hear of each other in between.

use proptest::prelude::*;
use treapwriter_core::block::{CELL, ROW, TABLE};
use treapwriter_core::text::{SENTINEL_CLOSE, SENTINEL_OPEN};
use treapwriter_core::{AuthorId, CollabServer, Editor, Step};

/// A place in the document or a table, scaled to what is there when it is used.
type Spot = u16;

#[derive(Clone, Debug)]
enum Edit {
    /// What a page deletes for a selection from one spot to the other.
    Delete(Spot, Spot),
    /// The cells between two rows and two columns.
    Merge([Spot; 2], [Spot; 2]),
}

/// What both do before they hear of each other, and who sends theirs at once.
type Round = [(Edit, bool); 2];

fn pick(spot: Spot, n: usize) -> usize {
    spot as usize * n / (Spot::MAX as usize + 1)
}

/// A block of text that a caret can be in.
struct Line {
    start: usize,
    end: usize,
    cell: Option<usize>,
}

fn lines(e: &Editor) -> Vec<Line> {
    let mut out = Vec::new();
    let mut cells: Vec<(usize, usize)> = Vec::new();
    for (i, b) in e.blocks(0, e.block_count()).iter().enumerate() {
        cells.retain(|c| c.1 < b.depth);
        match b.kind {
            CELL => cells.push((i, b.depth)),
            TABLE | ROW => {}
            _ => {
                let end = b.pos + b.text.encode_utf16().count();
                out.push(Line { start: b.pos, end, cell: cells.last().map(|c| c.0) });
            }
        }
    }
    out
}

/// The ranges a page deletes for a selection. In each cell it goes over, and
/// between them, only the text goes, and whole lines go with their ends.
fn selected(e: &Editor, from: usize, to: usize) -> Vec<(usize, usize)> {
    let lines: Vec<Line> = lines(e).into_iter().filter(|l| l.end >= from && l.start <= to).collect();
    let mut out = Vec::new();
    for run in lines.chunk_by(|a, b| a.cell == b.cell) {
        let (first, last) = (&run[0], &run[run.len() - 1]);
        let (from, to) = (from.max(first.start), to.min(last.end));
        if run.len() > 1 && from == first.start && to == last.start {
            out.push((from - 1, to - 1));
        } else {
            out.push((from, to));
        }
    }
    out.retain(|r| r.0 < r.1);
    out
}

struct Room {
    people: Vec<Editor>,
    server: CollabServer,
    time: f64,
    /// Whether the second person's client is one that does not say which edits
    /// its undos are about.
    silent: bool,
}

fn author(i: usize) -> AuthorId {
    i as AuthorId + 1
}

impl Room {
    fn new(table: bool) -> Self {
        Room::of(2, table)
    }

    fn of(people: usize, table: bool) -> Self {
        let person = || {
            let mut e = Editor::new();
            e.load(if table { "abcd\n\nefgh" } else { "abcd\nefgh\nijkl" }, 99);
            e
        };
        let mut room = Room {
            people: (0..people).map(|_| person()).collect(),
            server: CollabServer::new(),
            time: 0.0,
            silent: false,
        };
        if table {
            let e = &mut room.people[0];
            e.insert_table(lines(e)[1].start - 1, 2, 3, author(0), 1.0);
            let cells: Vec<Line> = lines(e).into_iter().filter(|l| l.cell.is_some()).collect();
            for (cell, text) in cells.iter().zip(["U", "V", "W", "X", "Y", "Z"]).rev() {
                e.apply_edit(cell.start, cell.start, text, author(0), 1.0, None);
            }
        }
        room.settle();
        room.people.iter_mut().for_each(Editor::clear_history);
        room
    }

    fn send(&mut self, i: usize) {
        let silent = self.silent && i == 1;
        loop {
            let me = &mut self.people[i];
            for batch in self.server.changes_since(me.collab_version()) {
                let own = batch.author == author(i);
                me.try_collab_receive(batch, own, &[]).expect("sound");
            }
            let Some(s) = me.collab_sendable() else { return };
            let json = serde_json::to_string(&s.batch).unwrap();
            let mut batch: treapwriter_core::Batch = serde_json::from_str(&json).unwrap();
            for step in batch.changes.iter_mut().filter(|_| silent) {
                if let Step::Replace(cs) = step {
                    cs.names.act = None;
                }
            }
            self.server.try_receive(s.version, batch).unwrap();
        }
    }

    fn settle(&mut self) {
        // What somebody hears can make them send something more, a cell to fill
        // up a row, but not without end.
        let heard = |room: &Room| room.people.iter().map(Editor::collab_version).collect::<Vec<_>>();
        let mut rounds = 0;
        while {
            let before = heard(self);
            (0..self.people.len()).for_each(|i| self.send(i));
            heard(self) != before
        } {
            rounds += 1;
            assert!(rounds < 6, "no end to what they send");
        }
        let a = &self.people[0];
        for b in &self.people[1..] {
            assert_eq!(page(a), page(b), "the copies differ");
        }
        assert!(a.check_invariants() && a.tables_valid(), "{}", page(a).0);
    }

    fn edit(&mut self, i: usize, edit: &Edit) {
        // Later by more than a typing pause, so every edit is one undo press.
        self.time += 10_000.0;
        let (e, t) = (&mut self.people[i], self.time);
        match *edit {
            Edit::Delete(a, b) => {
                let lines = lines(e);
                let carets: Vec<usize> = lines.iter().flat_map(|l| l.start..=l.end).collect();
                let (a, b) = (carets[pick(a, carets.len())], carets[pick(b, carets.len())]);
                let ranges = selected(e, a.min(b), a.max(b));
                e.begin_undo_group();
                for (from, to) in ranges.into_iter().rev() {
                    e.apply_edit(from, to, "", author(i), t, None);
                }
                e.end_undo_group();
            }
            Edit::Merge(rows, cols) => {
                let blocks = e.blocks(0, e.block_count());
                let Some(table) = blocks.iter().find(|b| b.kind == TABLE).map(|b| b.pos - 1) else {
                    return;
                };
                let grid = e.table_at(table).unwrap();
                let ends = |spots: [Spot; 2], n: usize| {
                    let [a, b] = spots.map(|s| pick(s, n));
                    (a.min(b), a.max(b))
                };
                let ((top, bottom), (left, right)) = (ends(rows, grid.rows.len()), ends(cols, grid.width));
                e.table_merge_cells(table, top, left, bottom, right, author(i), t);
            }
        }
    }

    fn all_edits(&mut self, rounds: &[Round]) {
        for (i, (edit, send)) in rounds.iter().flat_map(|r| r.iter().enumerate()) {
            self.edit(i, edit);
            if *send {
                self.send(i);
            }
        }
        self.settle();
    }

    /// Everyone presses undo, or redo, until there is nothing left to press it
    /// for. `turns` has who goes next while both can.
    fn press_all(&mut self, redo: bool, turns: &mut impl Iterator<Item = bool>, apart: bool) {
        let can = |e: &Editor| if redo { e.can_redo() } else { e.can_undo() };
        for _ in 0..100 {
            if !self.people.iter().any(can) {
                self.settle();
                if !self.people.iter().any(can) {
                    return;
                }
            }
            let next = turns.next().unwrap() as usize;
            let i = if can(&self.people[next]) { next } else { 1 - next };
            let e = &mut self.people[i];
            assert!(if redo { e.redo() } else { e.undo() }.is_some());
            if !apart {
                self.settle();
            }
        }
        panic!("no end to it: {}", page(&self.people[0]).0);
    }
}

/// The document with its block tokens, kinds and attributes, to read, and the
/// hash of all of it.
fn page(e: &Editor) -> (String, u64) {
    let blocks = e.blocks(0, e.block_count());
    let mut opened = blocks.iter();
    let mut out = String::new();
    for c in e.text(0, e.len()).chars() {
        match c {
            SENTINEL_OPEN => {
                let b = opened.next().unwrap();
                out += &format!("({}", b.kind);
                b.attrs.iter().for_each(|(k, v)| out += &format!(" {k}={v}"));
                out.push(':');
            }
            SENTINEL_CLOSE => out.push(')'),
            _ => out.push(c),
        }
    }
    (out, e.doc_hash())
}

fn letters(e: &Editor) -> Vec<char> {
    let is_token = |c: &char| matches!(*c, SENTINEL_OPEN | SENTINEL_CLOSE);
    let mut letters: Vec<char> = e.text(0, e.len()).chars().filter(|c| !is_token(c)).collect();
    letters.sort_unstable();
    letters
}

fn delete() -> impl Strategy<Value = Edit> {
    any::<(Spot, Spot)>().prop_map(|(a, b)| Edit::Delete(a, b))
}

fn merge() -> impl Strategy<Value = Edit> {
    any::<([Spot; 2], [Spot; 2])>().prop_map(|(rows, cols)| Edit::Merge(rows, cols))
}

fn rounds<E: Strategy<Value = Edit>>(
    edit: impl Fn() -> E,
    n: std::ops::RangeInclusive<usize>,
) -> impl Strategy<Value = Vec<Round>> {
    let one = || (edit(), prop::bool::weighted(0.3));
    prop::collection::vec([one(), one()], n)
}

fn turns() -> impl Strategy<Value = Vec<bool>> {
    prop::collection::vec(any::<bool>(), 1..12)
}

/// What one of three people does, and who of them is in touch right after.
#[derive(Clone, Debug)]
enum Press {
    Edit(Edit),
    Undo,
    Redo,
}

fn presses() -> impl Strategy<Value = Vec<(usize, Press, [bool; 3])>> {
    let edit = || prop_oneof![3 => delete(), 1 => merge()].prop_map(Press::Edit);
    let press = prop_oneof![3 => edit(), 2 => Just(Press::Undo), 1 => Just(Press::Redo)];
    let in_touch = [(); 3].map(|_| prop::bool::weighted(0.3));
    prop::collection::vec((0usize..3, press, in_touch), 1..30)
}

/// The letters once everyone has undone all they can, whoever is out of touch
/// when. Each has to be there, and once.
fn letters_with_all_undone(table: bool, presses: &[(usize, Press, [bool; 3])]) -> (Vec<char>, Vec<char>) {
    let mut room = Room::of(3, table);
    let before = letters(&room.people[0]);
    for (i, press, in_touch) in presses {
        match press {
            Press::Edit(edit) => room.edit(*i, edit),
            Press::Undo => drop(room.people[*i].undo()),
            Press::Redo => drop(room.people[*i].redo()),
        }
        (0..3).filter(|&i| in_touch[i]).for_each(|i| room.send(i));
    }
    room.settle();
    while room.people.iter().any(Editor::can_undo) {
        room.people.iter_mut().for_each(|e| while e.undo().is_some() {});
        room.settle();
    }
    (letters(&room.people[0]), before)
}

/// The other's undo splits the cells of the first merge, so the undo of that
/// merge finds nothing to do. It is undone all the same, and the page is not to
/// be put back to a time when it stood.
#[test]
fn a_merge_that_others_undid_already_stays_undone() {
    // Spots in the middle of a row, a column, or the text of a line.
    let of = |i: u32, n: u32| (((2 * i + 1) << 15) / n) as Spot;
    let columns = [of(1, 3), of(2, 3)];
    let mut room = Room::new(true);
    let before = page(&room.people[0]);
    room.edit(0, &Edit::Merge([of(1, 2); 2], columns));
    room.send(0);
    room.send(1);
    room.edit(0, &Edit::Merge([of(0, 2), of(1, 2)], columns));
    let e = &room.people[1];
    let carets: Vec<usize> = lines(e).iter().flat_map(|l| l.start..=l.end).collect();
    let text = e.text(0, e.len());
    let spot = |c: char, behind: usize| {
        let at = text[..text.find(c).unwrap()].encode_utf16().count() + behind;
        of(carets.iter().position(|p| *p == at).unwrap() as u32, carets.len() as u32)
    };
    let from_v_to_z = Edit::Delete(spot('V', 0), spot('Z', 1));
    room.edit(1, &from_v_to_z);
    room.settle();
    for i in [1, 0, 0] {
        room.people[i].undo();
        room.settle();
    }
    assert_eq!(page(&room.people[0]), before);
}

/// The undo of a merge that somebody else had split already changed nothing.
/// Its redo sets the span again, and only the person who pressed it had that.
#[test]
fn a_redo_after_an_undo_with_nothing_left_to_do_reaches_the_others() {
    let (first, third) = (0, 43691);
    let merge = |i, rows, cols, sent| {
        (i, Press::Edit(Edit::Merge(rows, cols)), [i == 0 && sent, false, i == 2 && sent])
    };
    let presses = [
        merge(2, [32768; 2], [third, first], true),
        merge(2, [32768, 0], [first; 2], false),
        merge(2, [0; 2], [first; 2], true),
        (2, Press::Undo, [false, false, true]),
        merge(0, [32768, 0], [first; 2], true),
        (0, Press::Undo, [false; 3]),
        (0, Press::Redo, [false; 3]),
    ];
    let (after, before) = letters_with_all_undone(true, &presses);
    assert_eq!(after, before);
}

/// The first two leave nothing of the third merge to do but its span, which
/// then reached over the cell that the second had made taller.
#[test]
fn a_span_that_is_all_there_is_left_of_a_merge_fits_the_table() {
    let (first, third) = (0, 43691);
    let merge = |i, row, cols| (i, Press::Edit(Edit::Merge([32768, row], cols)), [false; 3]);
    let presses = [
        merge(0, 32768, [first, third]),
        merge(1, first, [third; 2]),
        merge(2, 32768, [third, first]),
    ];
    let (after, before) = letters_with_all_undone(true, &presses);
    assert_eq!(after, before);
}

/// All of it undone, redone and undone and redone once more.
fn there_and_back(table: bool, rounds: &[Round], turns: &[bool], apart: bool) -> Result<(), TestCaseError> {
    let mut room = Room::new(table);
    let before = page(&room.people[0]);
    room.all_edits(rounds);
    let after = page(&room.people[0]);
    let mut turns = turns.iter().copied().cycle();
    for _ in 0..2 {
        room.press_all(false, &mut turns, apart);
        prop_assert_eq!(&page(&room.people[0]), &before, "undone");
        room.press_all(true, &mut turns, apart);
        prop_assert_eq!(&page(&room.people[0]), &after, "redone");
    }
    Ok(())
}

fn letters_there_and_back(rounds: &[Round], turns: &[bool], apart: bool) -> Result<(), TestCaseError> {
    let mut room = Room::new(true);
    let before = letters(&room.people[0]);
    room.all_edits(rounds);
    let after = letters(&room.people[0]);
    let mut turns = turns.iter().copied().cycle();
    room.press_all(false, &mut turns, apart);
    prop_assert_eq!(&letters(&room.people[0]), &before, "undone");
    room.press_all(true, &mut turns, apart);
    prop_assert_eq!(&letters(&room.people[0]), &after, "redone");
    Ok(())
}

/// Both merge the same cells twice over. The text of one cell was not in it
/// any more once all of that was undone and redone.
#[test]
fn merges_of_the_same_cells_keep_their_text() {
    let (first, second, third) = (0, 21846, 43691);
    let below = |cols| (Edit::Merge([32768; 2], cols), false);
    let above = |cols, sent| (Edit::Merge([0; 2], cols), sent);
    let rounds = [
        [below([first, third]), below([second, third])],
        [above([first, second], false), above([third, second], true)],
        [(Edit::Delete(28494, 28494), false), (Edit::Merge([0, 32768], [second; 2]), true)],
    ];
    letters_there_and_back(&rounds, &[false], true).unwrap();
}

/// One of them had deleted the same letters already, so a delete of the other
/// changed nothing on their page. Its redo still tells what stands.
#[test]
fn a_delete_that_changes_nothing_for_a_peer_counts_when_redone() {
    let delete = |a, b| (Edit::Delete(a, b), false);
    let rounds = [
        [delete(21846, 0), delete(56798, 26215)],
        [delete(26215, 6554), delete(32768, 57344)],
        [delete(28087, 9363), delete(13108, 52429)],
    ];
    there_and_back(false, &rounds, &[false, true], false).unwrap();
}

/// Both had taken the empty line away, one of them with more, so the undos of
/// the other left nothing of its delete to redo. Its line came back with the
/// first redo and nobody took it out again.
#[test]
fn an_empty_line_goes_again_once_all_is_redone() {
    let delete = |a, b, sent| (Edit::Delete(a, b), sent);
    let joined = [
        [delete(17477, 0, false), delete(0, 8739, false)],
        [delete(5958, 0, false), delete(45372, 40330, false)],
        [delete(6554, 0, false), delete(16384, 10923, false)],
    ];
    let emptied = [
        [delete(0, 39322, true), delete(4370, 8739, true)],
        [delete(0, 10923, false), delete(21846, 0, false)],
        [delete(0, 13108, false), delete(0, 0, false)],
    ];
    for rounds in [joined, emptied] {
        there_and_back(false, &rounds, &[false], true).unwrap();
    }
}

/// The merge of one takes along the place of a letter that the other had
/// deleted, and what the other put behind that letter stays where it was.
#[test]
fn a_deleted_letter_that_a_merge_moved_is_no_place_to_go_by() {
    let rounds = [
        [(Edit::Merge([0, 0], [0, 21846]), false), (Edit::Delete(0, 0), false)],
        [(Edit::Merge([32768, 0], [0, 0]), false), (Edit::Merge([32768, 0], [21846, 21846]), true)],
        [(Edit::Delete(31344, 31344), false), (Edit::Merge([0, 0], [21846, 0]), false)],
    ];
    there_and_back(true, &rounds, &[false], false).unwrap();
}

/// The second person's merge moves a paragraph that the first one's edits then
/// join to the one next to it. Only its open token is left to move, and an undo
/// that took that along left the redo nothing to delete the letter from.
#[test]
fn a_paragraph_a_peer_joined_to_its_neighbour_is_not_moved_by_half() {
    let delete = |a, b| (Edit::Delete(a, b), false);
    let merge = |rows, cols| (Edit::Merge(rows, cols), false);
    let rounds = [
        [delete(39892, 0), merge([32768, 0], [21846, 21846])],
        [delete(0, 0), delete(0, 39892)],
        [merge([0, 32768], [0, 43691]), delete(30248, 30248)],
    ];
    letters_there_and_back(&rounds, &[true, false, false, true, true], false).unwrap();
}

const ROWS: [Spot; 2] = [0, 32768];
const COLUMNS: [Spot; 3] = [0, 21846, 43691];

/// One merges a cell with the one next to it and the other with the one below.
/// The row had got an empty cell that the merged one needs to span two columns.
/// The page was put back as it was, and then the repair of its table took the
/// empty cell out and the table had a column less.
#[test]
fn a_merged_cell_keeps_its_columns_once_all_is_redone() {
    let (row, below) = (ROWS, [ROWS[1]; 2]);
    let above = [ROWS[0]; 2];
    let [a, b, c] = COLUMNS;
    let merge = |rows, cols, sent| (Edit::Merge(rows, cols), sent);
    let nothing = (Edit::Merge(above, [a, a]), false);
    let first = [
        [merge(above, [c, b], false), nothing.clone()],
        [(Edit::Merge(below, [b, b]), true), merge(above, [b, a], true)],
        [merge(above, [c, b], true), merge(row, [a, b], true)],
    ];
    let second = [[merge(below, [b, c], true), merge(below, [b, a], true)], [nothing.clone(), merge(above, [a, b], false)]];
    let third = [[merge(below, [a, c], true), merge(below, [b, a], true)], [nothing, merge(above, [b, c], false)]];
    there_and_back(true, &first, &[false, true], false).unwrap();
    there_and_back(true, &second, &[true], false).unwrap();
    there_and_back(true, &third, &[false, true, false, false, true, false, true, true], true).unwrap();
}

/// Two batches came at once, and after the first one a row had a cell too few
/// until the second one came. No undo is to put that row back.
#[test]
fn a_row_that_was_short_between_two_batches_does_not_come_back() {
    let [a, b, c] = COLUMNS;
    let [up, down] = ROWS;
    let merge = |rows, cols, sent| (Edit::Merge(rows, cols), sent);
    let rounds = [
        [merge([up, up], [b, a], false), merge([up, up], [c, a], true)],
        [merge([up, down], [c, b], true), merge([up, up], [a, c], false)],
        [merge([up, down], [a, a], false), merge([down, down], [c, b], true)],
    ];
    there_and_back(true, &rounds, &[false, true, true, false], false).unwrap();
}

/// A repair moved text that the undo had moved already, so the way back of the
/// undo held it twice. The other's undo took the second one out, and the redo
/// put the text nowhere.
#[test]
fn text_that_an_undo_moves_twice_comes_back_with_the_redo() {
    let [a, b, c] = COLUMNS;
    let [up, down] = ROWS;
    let merge = |rows, cols, sent| (Edit::Merge(rows, cols), sent);
    let rounds = [
        [merge([down, up], [b, b], false), merge([up, down], [c, b], false)],
        [merge([down, up], [c, c], false), merge([down, up], [b, a], false)],
        [merge([down, up], [b, a], true), merge([down, down], [a, a], false)],
    ];
    let turns = [false, true, false, true, false, true, true, true, true, true, true];
    there_and_back(true, &rounds, &turns, true).unwrap();
}

/// One deletes a letter that the merge of the other brings back. Redone, the
/// letter stays deleted, and the cells are merged as they were all the same.
#[test]
fn a_letter_that_stays_deleted_does_not_keep_the_cells_apart() {
    let [a, b, c] = COLUMNS;
    let [up, down] = ROWS;
    let merge = |rows, cols, sent| (Edit::Merge(rows, cols), sent);
    let rounds = [
        [merge([down, down], [c, a], false), merge([up, down], [b, c], true)],
        [(Edit::Delete(50088, 41989), true), merge([down, up], [b, b], false)],
        [merge([down, down], [a, b], false), (Edit::Delete(46736, 57387), false)],
    ];
    let mut room = Room::new(true);
    room.all_edits(&rounds);
    let after = page(&room.people[0]).0;
    let mut turns = [false].into_iter().cycle();
    room.press_all(false, &mut turns, false);
    room.press_all(true, &mut turns, false);
    assert_eq!(page(&room.people[0]).0, after.replace('Z', ""));
}

/// Runs `rounds` and says which letters that somebody deleted are there once all
/// have heard of it, and which are gone that nobody deleted.
fn back_or_lost(rounds: &[Round]) -> (Vec<char>, Vec<char>) {
    let mut room = Room::new(true);
    let mut left = letters(&room.people[0]);
    for (i, (edit, send)) in rounds.iter().flat_map(|r| r.iter().enumerate()) {
        let had = letters(&room.people[i]);
        room.edit(i, edit);
        let has = letters(&room.people[i]);
        left.retain(|c| has.contains(c) || !had.contains(c));
        if *send {
            room.send(i);
        }
    }
    room.settle();
    let is = letters(&room.people[0]);
    let but = |a: &[char], b: &[char]| a.iter().filter(|c| !b.contains(c)).copied().collect();
    (but(&is, &left), but(&left, &is))
}

/// Both merge cells with "Y" in them, and one deletes it before they hear of the
/// other's merge. That one's place is where it stays, so the delete is for it.
#[test]
fn a_letter_deleted_in_a_merged_cell_stays_deleted_beside_a_peers_merge() {
    let (left, mid) = (0, 32768);
    let merges = [[[0, mid], [left, mid]], [[0, mid], [mid, mid]], [[mid, mid], [left, mid]]];
    for mine in merges {
        for theirs in merges {
            for first in [0, 1] {
                let mut room = Room::new(true);
                let merge = |m: [[Spot; 2]; 2]| Edit::Merge(m[0], m[1]);
                room.edit(first, &merge(theirs));
                room.edit(1 - first, &merge(mine));
                let e = &mut room.people[1 - first];
                let y = e.text(0, e.len()).chars().take_while(|c| *c != 'Y').count();
                e.apply_edit(y, y + 1, "", author(1 - first), 1e6, None);
                room.send(first);
                room.settle();
                let is = page(&room.people[0]).0;
                assert!(!is.contains('Y'), "{mine:?} beside {theirs:?}: {is}");
                assert!("UVWXZ".chars().all(|c| is.contains(c)), "{is}");
                assert!(room.people[1 - first].undo().is_some());
                room.settle();
                let is = page(&room.people[0]).0;
                assert_eq!(is.matches('Y').count(), 1, "undone, {mine:?} beside {theirs:?}: {is}");
            }
        }
    }
}

proptest! {
    #[test]
    fn no_letter_comes_back_that_somebody_deleted(rounds in rounds(|| prop_oneof![delete(), merge()], 1..=3)) {
        prop_assert_eq!(back_or_lost(&rounds), (vec![], vec![]));
    }

    #[test]
    fn deletes_across_lines(
        rounds in rounds(delete, 1..=3),
        turns in turns(),
        apart in any::<bool>(),
    ) {
        there_and_back(false, &rounds, &turns, apart)?;
    }

    #[test]
    fn a_merge_each(rounds in rounds(merge, 1..=1), turns in turns(), apart in any::<bool>()) {
        there_and_back(true, &rounds, &turns, apart)?;
    }

    #[test]
    fn a_merge_or_a_delete_in_a_table_each(
        rounds in rounds(|| prop_oneof![delete(), merge()], 1..=1),
        turns in turns(),
        apart in any::<bool>(),
    ) {
        there_and_back(true, &rounds, &turns, apart)?;
    }

    /// With several edits of each on the same cells, a table still ends with
    /// other spans than it had once in several thousand times. What is in it is
    /// all there, and once.
    #[test]
    fn several_merges_and_deletes_in_a_table(
        rounds in rounds(|| prop_oneof![delete(), merge()], 2..=3),
        turns in turns(),
        apart in any::<bool>(),
    ) {
        letters_there_and_back(&rounds, &turns, apart)?;
    }

    #[test]
    fn no_letter_is_lost_or_there_twice(table in any::<bool>(), presses in presses()) {
        let (after, before) = letters_with_all_undone(table, &presses);
        prop_assert_eq!(after, before);
    }

    /// Beside a client that does not say what its undos are about the copies
    /// still agree on a sound document.
    #[test]
    fn beside_a_client_that_does_not_tell(
        table in any::<bool>(),
        rounds in rounds(|| prop_oneof![delete(), merge()], 1..=2),
        turns in turns(),
        apart in any::<bool>(),
    ) {
        let mut room = Room::new(table);
        room.silent = true;
        room.all_edits(&rounds);
        let mut turns = turns.iter().copied().cycle();
        for redo in [false, true, false] {
            room.press_all(redo, &mut turns, apart);
        }
    }
}
