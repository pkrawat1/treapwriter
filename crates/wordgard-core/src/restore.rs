//! The editor's side of [`crate::past`]: noting what each change is about to
//! take away, and putting right what an undo or redo beside other people's
//! edits left different from the last time the same edits stood.

use std::cell::OnceCell;
use std::collections::HashMap;
use std::sync::Arc;

use super::*;
use crate::change::{first_change, is_image, SENTINELS};
use crate::past::{in_order, is_in, is_token, Before, Content, Looked, Own, Role, What, Whose};
use crate::rebase::{text_change, Moved};
use crate::validate::map_open;

/// Longest text put right, so that an undo of a change all over a long document
/// does not compare all of it.
const MAX_TEXT: usize = 1 << 18;
/// Most cells of the table that compares two texts.
const MAX_COMPARED: usize = 1 << 21;
/// Most stretches of text moved to put one right.
const MAX_MOVED: usize = 256;
/// Most characters looked at to find them. In a line of one letter over and over,
/// a stretch can start anywhere and goes on to the end.
const MAX_LOOKED_AT: usize = 1 << 24;

struct OwnSteps<'a> {
    collab: &'a CollabClient,
    history: &'a History,
    /// Steps that an undo or redo is about to be made of, so that there is
    /// something left of them.
    but: &'a [(u64, u64)],
    settled: OnceCell<Vec<(u64, u64)>>,
}

impl Own for OwnSteps<'_> {
    fn number(&self, id: u64) -> Option<u64> {
        self.collab.number_sent(id)
    }

    fn settled(&self, id: u64) -> bool {
        let settled = self.settled.get_or_init(|| in_order(self.history.settled()));
        is_in(settled, id) && !self.but.iter().any(|r| (r.0..r.1).contains(&id))
    }

    fn waits(&self, id: u64) -> Option<&[(u64, u64)]> {
        self.history.waits(id).map(Vec::as_slice)
    }
}

/// A character of a [`Content`], and all that has to be the same for it to stay.
#[derive(PartialEq)]
struct Glyph {
    c: char,
    author: AuthorId,
    /// Of an open token.
    kind: Option<BlockKind>,
}

/// An image whose paragraph an undo or redo takes away from around it: where its
/// text starts, that text, and what the paragraph had.
pub(super) struct JoinedImage {
    at: usize,
    text: String,
    kind: u8,
    was: [Option<String>; 2],
}

/// The attributes with what an image, and the kind of its paragraph, were
/// before someone suggested another.
const IMAGE_RECORDS: [&str; 2] = ["was-image", "was-kind"];

impl Editor {
    /// What is the document's is not in it: that stays when its block goes (see
    /// [`Editor::keep_page`]), whichever edits stand.
    pub(super) fn content(&self, from: usize, to: usize) -> Content {
        let mut blocks = Vec::new();
        self.blocks.each_in_range(from, to, &mut |pos, b| {
            let mut block = b.clone();
            block.attrs.retain(|k, _| attr::of_document(k).is_none());
            blocks.push((pos - from, block));
        });
        Content {
            text: self.doc.raw(from, to).encode_utf16().collect(),
            runs: self.authors.project_styled(from, to),
            blocks,
        }
    }

    /// `[from, to)` is about to be changed into `new` units.
    pub(super) fn keep_past(&mut self, from: usize, to: usize, new: usize, what: What) {
        self.content_seq += 1;
        let old = if from < to { self.content(from, to) } else { Content::default() };
        self.past.record(self.collab.next_id(), from, old, new, what);
    }

    pub(super) fn set_bit(&mut self, from: usize, to: usize, bit: u8, on: bool) {
        self.keep_past(from, to, to - from, What::Look);
        self.authors.set_bit(from, to, bit, on);
        // An index of suggested formats has to see a bit go with nothing else
        // changed: a peer's step can turn it off without knowing of them.
        if from < to {
            self.authors.touched.push((from, to - from, to - from));
        }
    }

    pub(super) fn set_mark_value(&mut self, from: usize, to: usize, key: &str, value: Option<&str>) {
        self.keep_past(from, to, to - from, What::Look);
        self.authors.set_attr(from, to, key, value);
    }

    pub(super) fn set_kind_at(&mut self, open: usize, kind: BlockKind) {
        self.keep_past(open, open + 1, 1, What::Look);
        self.blocks.set_kind(open, kind);
        self.authors.touched.push((open, 1, 1));
    }

    /// The numbers of the steps on the unconfirmed list are other ones than
    /// before.
    pub(super) fn renumbered(&mut self) {
        let ahead = self.collab.next_id().wrapping_sub(self.collab.next_step());
        self.history.keep_numbers(ahead);
    }

    /// For tests: typed text that waits to be sent is joined into fewer steps
    /// once there are `steps` of them, and again after every edit from there on.
    #[doc(hidden)]
    pub fn join_typing_after(&mut self, steps: usize) {
        self.collab.join_after(steps);
    }

    /// Join what was typed and waits to be sent into fewer steps.
    pub(super) fn join_typed(&mut self) {
        let mut apart = Vec::new();
        self.history.told_apart(&mut apart);
        self.collab.told_apart(&mut apart);
        apart.sort_unstable();
        let Some(joined) = self.collab.join_typed(&apart) else { return };
        self.renumbered();
        self.history.join(&joined, |n| self.collab.step(n));
    }

    fn own_steps<'a>(&'a self, but: &'a [(u64, u64)]) -> OwnSteps<'a> {
        OwnSteps { collab: &self.collab, history: &self.history, but, settled: OnceCell::new() }
    }

    /// Put right what the undo or redo with `role`, which has just been made,
    /// left different from when the same edits stood last. Returns the steps.
    pub(super) fn put_right(&mut self, role: &Arc<Role>) -> Vec<Step> {
        self.put_right_after(role, &mut Looked::default())
    }

    fn put_right_after(&mut self, role: &Arc<Role>, looked: &mut Looked) -> Vec<Step> {
        let replayed = match &**role {
            Role::Undo(_) => Replayed::Undo,
            _ => Replayed::Redo,
        };
        let Some(of) = role.of().filter(|_| self.history_rebased) else {
            return Vec::new();
        };
        let on_top = self.history.top_edit(replayed) == Some(&of.ranges);
        let mut steps = self.put_right_as(role, replayed, on_top, true, looked);
        // The wide look at these as well takes a press a seventh longer and puts
        // next to nothing right.
        for owed in self.past.owed().iter().rev().filter(|o| !Arc::ptr_eq(o, role)) {
            steps.extend(self.put_right_as(owed, replayed, on_top, false, looked));
        }
        if self.history.settle() {
            *looked = Looked::default();
        }
        steps
    }

    /// [`Editor::put_right`] for the undos and redos that a peer's batch has
    /// come in under. Whoever's comes last at the server sees to it.
    pub(super) fn put_right_unconfirmed(&mut self) -> Vec<Step> {
        let mut roles: Vec<Arc<Role>> = Vec::new();
        for role in self.collab.roles().rev().filter(|r| r.of().is_some()) {
            if roles.len() < 64 && !roles.last().is_some_and(|l| Arc::ptr_eq(l, role)) {
                roles.push(role.clone());
            }
        }
        let mut all = Vec::new();
        let mut looked = Looked::default();
        for role in roles {
            all.extend(self.put_right_after(&role, &mut looked));
        }
        all
    }

    /// Where a peer undoes a merge, of those with `roles`, and a merge of ours that
    /// shares cells with it stands, put the page to what it was with ours alone.
    /// The undo knows only where its own merge took the text from, and that need
    /// not be where ours has it. Nobody but us has seen that page, so we send it, as
    /// a redo of ours: that is what tells the others which edits stand.
    pub(super) fn put_right_beside_ours(&mut self, roles: &[(Arc<Role>, u64)], mending: &Arc<Role>) -> Vec<Step> {
        let mut steps = Vec::new();
        for (role, _) in roles.chunk_by(|a, b| Arc::ptr_eq(&a.0, &b.0)).map(|c| &c[0]) {
            if !matches!(**role, Role::Undo(_)) {
                continue;
            }
            let own = self.own_steps(&[]);
            let before = self.past.same_edits_as(role, &own, Whose::Ours, &mut Looked::default());
            let Some(before) = before else { continue };
            let Some((now, then)) = self.differs(role, (&before, Whose::Ours), None) else { continue };
            if !now.has_cell() && !then.has_cell() {
                continue;
            }
            // The undo can have left nothing to undo of ours, and then nobody
            // would count it as standing.
            let emptied = before.ours.filter(|n| self.own_steps(&[]).settled(*n));
            let again = emptied.and_then(|n| self.history.waits(n).cloned());
            // What two people did alike comes undone with the first undo of either,
            // as a text that both deleted comes back. Else the undo would seem to
            // be taken back at once.
            let count = |of: &[(u64, u64)]| of.iter().map(|r| r.1 - r.0).sum::<u64>();
            let ours = before.ours.and_then(|n| self.history.edit_with(n));
            let alike = ours.zip(role.of()).is_some_and(|(ours, of)| count(ours) == count(&of.ranges));
            let alike = alike && role.of().is_some_and(|of| self.past.changed_nothing(of));
            if alike && self.past.ahead_of(role, &before, &now) == then {
                continue;
            }
            self.past.paid(role);
            let is_next = again.as_ref().is_some_and(|of| self.history.is_next(of));
            let again = again.map(|of| {
                self.history.stands_again(&of);
                self.role_for(&of, Replayed::Redo)
            });
            if let Some(role) = &again {
                self.collab.note(mending);
                self.past.enter(role.clone());
            }
            let grown = then.text.len() as isize - now.text.len() as isize;
            let scope = self.repair_scope_around(before.from, before.to, grown);
            let (made, entries) = self.restore(before.from, &now, &then, Replayed::Redo);
            match is_next {
                true => self.history.add_to_top(&made, entries, Replayed::Redo),
                false => self.history.rebase_over(&made),
            }
            if let Some(role) = &again {
                if !made.iter().any(|s| matches!(s, Step::Replace(_))) {
                    self.push_empty_replace();
                }
                self.collab.note(role);
                self.past.enter(mending.clone());
            }
            steps.extend(made);
            steps.extend(self.repair_structure_but(scope, true));
            self.history.settle();
        }
        steps
    }

    /// Put the record of what an image was (`was-image`) back on that image,
    /// once a peer's `batch` has come in under edits of ours. Its size is in
    /// its text, where the changes of two people both stay, but the record is
    /// on its block, where the last one wins: a resize undone here takes the
    /// record off that a peer's resize of the image came with. And a line put
    /// in front of the image takes over the block that the record goes to.
    /// Either way the size would stay with nothing to reject. And so it would
    /// once the last of two who resized it at once undoes that, unless their
    /// entry knows of the other record. Returns the steps.
    pub(super) fn put_back_image_records(&mut self, batch: &[Step]) -> Vec<Step> {
        let all: Vec<&Step> = batch.iter().chain(&self.collab.unconfirmed).collect();
        // By where the image is now, what they say of it last and what we do.
        let mut said: BTreeMap<usize, [Option<Option<String>>; 2]> = BTreeMap::new();
        let mut strays: Vec<(usize, usize, String)> = Vec::new();
        for (i, step) in all.iter().enumerate() {
            let Step::BlockAttr { open_pos, key, value, .. } = step else {
                continue;
            };
            if attr::was(key) != Some(attr::IMAGE) {
                continue;
            }
            let since = || all[i + 1..].iter().filter_map(|s| text_change(s));
            let side = usize::from(i >= batch.len());
            // The change of the text it is about comes right before it.
            let text = all[side * batch.len()..i]
                .iter()
                .rev()
                .take_while(|s| !matches!(s, Step::Block { .. } | Step::BlockAttr { .. }))
                .find_map(|s| text_change(s));
            let at = text.map_or(open_pos + 1, first_change);
            let at = since().fold(at, |p, cs| cs.map_pos(p, Assoc::After));
            let Some(open) = self.blocks.open_at_or_before(at) else {
                continue;
            };
            said.entry(open).or_default()[side] = Some(value.clone());
            let block = since().try_fold(*open_pos, map_open);
            if let (Some(block), Some(value)) = (block.filter(|b| *b != open), value) {
                strays.push((block, open, value.clone()));
            }
        }
        let key = [crate::marks::attr::WAS, attr::IMAGE].concat();
        let has = |e: &Self, open: usize| e.blocks.attr_at(open, &key).map(str::to_string);
        let image = |e: &Self, open: usize| is_image(&e.line_at(open));
        let mut steps = Vec::new();
        let mut set = |e: &mut Self, open_pos: usize, value: Option<String>| {
            let step = Step::BlockAttr { open_pos, key: key.clone(), prev: has(e, open_pos), value };
            e.apply_block_attr(&step);
            steps.push(step);
        };
        for (block, open, value) in strays {
            if has(self, block).as_ref() == Some(&value) && !image(self, block) && image(self, open) {
                set(self, block, None);
                set(self, open, Some(value));
            }
        }
        for (open, [theirs, ours]) in said {
            if let (Some(theirs), Some(Some(_))) = (&theirs, &ours) {
                self.history.stood_under(open, &key, theirs.as_ref(), self.collab.first_id());
            }
            let value = ours.flatten().or(theirs.flatten());
            if value.is_some() && has(self, open).is_none() && image(self, open) {
                set(self, open, value);
            }
        }
        self.history.rebase_over(&steps);
        steps
    }

    /// The images whose paragraph `step`, one of an undo or redo, takes away
    /// from around them.
    pub(super) fn images_joined_by(&self, step: &Step) -> Vec<JoinedImage> {
        let mut found = Vec::new();
        let mut pos = 0;
        for section in text_change(step).iter().flat_map(|cs| &cs.sections) {
            let gone = match section {
                Section::Retain(n) => {
                    pos += n;
                    continue;
                }
                Section::Replace { del_len_u16, .. } => *del_len_u16,
            };
            pos += gone;
            // Of all the paragraphs that go, only the text of the last stays.
            let open = pos.saturating_sub(1);
            let Some(kind) = self.blocks.kind_at(open).filter(|_| gone > 0) else {
                continue;
            };
            let text = self.line_at(open);
            if is_image(&text) {
                let has = |key| self.blocks.attr_at(open, key).map(str::to_string);
                found.push(JoinedImage { at: pos, text, kind, was: IMAGE_RECORDS.map(has) });
            }
        }
        found
    }

    /// The text of the block at `open` before what it contains.
    fn line_at(&self, open: usize) -> String {
        let end = self.blocks.open_after(open).unwrap_or(self.doc.len());
        let text = self.doc.raw(open + 1, end);
        text.split(SENTINELS).next().unwrap_or_default().to_string()
    }

    /// Once `cs` is made, give the paragraph that each of `images` is in now
    /// what it had on the one that is gone. Someone else has resized the image
    /// since the line break in front of it was made, and their size would stay
    /// with nothing to reject, or made a heading of the empty line, which would
    /// show the image as its source. Returns the steps, which are of the same
    /// undo or redo.
    pub(super) fn keep_images(&mut self, images: Vec<JoinedImage>, cs: &ChangeSet) -> Vec<Step> {
        let mut steps = Vec::new();
        for JoinedImage { at, text, kind, was } in images {
            let Some(open_pos) = self.blocks.open_at_or_before(cs.map_pos(at, Assoc::After)) else {
                continue;
            };
            if self.line_at(open_pos) != text {
                continue;
            }
            let prev = self.blocks.kind_at(open_pos).unwrap_or(kind);
            if prev != kind {
                self.set_kind_at(open_pos, kind);
                let step = Step::Block { open_pos, kind, prev };
                self.collab.unconfirmed.push(step.clone());
                self.push_log_block(open_pos, kind, self.local_author, self.last_time);
                steps.push(step);
            }
            let [image, was_kind] = was;
            let mut give = |key: &str, value: Option<String>| {
                let there = self.blocks.attr_at(open_pos, key).map(str::to_string);
                if there != value {
                    let step = Step::BlockAttr { open_pos, key: key.to_string(), prev: there, value };
                    self.apply_block_attr(&step);
                    steps.push(step);
                }
            };
            if image.is_some() {
                give(IMAGE_RECORDS[0], image);
            }
            if prev != kind {
                give(IMAGE_RECORDS[1], was_kind);
            }
        }
        steps
    }

    /// `on_top` says that the last entry of the stack that `replayed` adds to
    /// takes the undo or redo back, and is to take this back too. For `wide` see
    /// [`Editor::when_same_edits`].
    fn put_right_as(
        &mut self,
        role: &Arc<Role>,
        replayed: Replayed,
        on_top: bool,
        wide: bool,
        looked: &mut Looked,
    ) -> Vec<Step> {
        // Not what an undo of a peer, still to be seen to, has brought back.
        let redo = replayed == Replayed::Redo && matches!(**role, Role::Redo(_));
        let redone = (on_top && redo).then_some(role);
        let Some((before, whose)) = self.when_same_edits(role, &[], redone, wide, looked) else {
            return Vec::new();
        };
        self.past.paid(role);
        let Some((now, then)) = self.differs(role, (&before, whose), redone) else {
            return Vec::new();
        };
        *looked = Looked::default();
        let grown = then.text.len() as isize - now.text.len() as isize;
        let scope = self.repair_scope_around(before.from, before.to, grown);
        let (mut steps, entries) = self.restore(before.from, &now, &then, replayed);
        match on_top {
            true => self.history.add_to_top(&steps, entries, replayed),
            false => self.history.rebase_over(&steps),
        }
        // What stands around it need not be what stood there then.
        steps.extend(self.repair_structure_but(scope, true));
        steps
    }

    /// What was there when the same edits stood last. `but` is an edit of ours that
    /// counts though nothing is left of its entry.
    ///
    /// Two merges that share cells take the same text, but only to put it into
    /// another cell. So whose it is does not matter with those, and with `wide` a
    /// time counts as well when only one of the two stood.
    fn when_same_edits(
        &self,
        role: &Arc<Role>,
        but: &[(u64, u64)],
        redone: Option<&Arc<Role>>,
        wide: bool,
        looked: &mut Looked,
    ) -> Option<(Before, Whose)> {
        let own = self.own_steps(but);
        if let Some(before) = self.past.same_edits(role, &own, looked) {
            return Some((before, Whose::Clear));
        }
        if !wide {
            return None;
        }
        let before = self.past.same_edits_as(role, &own, Whose::NoMatter, looked)?;
        let (now, then) = self.differs(role, (&before, Whose::NoMatter), redone)?;
        (now.has_cell() || then.has_cell()).then_some((before, Whose::NoMatter))
    }

    /// The text of `before` as it is and as it was, if it is to be put right.
    /// `redone` has the role that is seen to, if a redo is on top or is to be.
    fn differs(
        &self,
        role: &Arc<Role>,
        (before, whose): (&Before, Whose),
        redone: Option<&Arc<Role>>,
    ) -> Option<(Content, Content)> {
        if before.to > self.doc.len() || before.to - before.from > MAX_TEXT {
            return None;
        }
        let now = self.content(before.from, before.to);
        let mut then = self.past.content(before, &now);
        // Letters only change places. One that is missing has an entry of its own
        // to come back with, and would be there twice then, so the page is put
        // right without it. One that an undo took away would come back with a redo
        // only, and be gone with every edit undone. What a redo takes away, the
        // entry on top gives back. But only what a redone edit had deleted may go.
        // The time before can also be one before the letter was typed, if peers
        // have left nothing to undo of the typing, and an undo of theirs may have
        // brought it back since.
        let mut gone = missing(letters(&now.text), letters(&then.text));
        if let Some(role) = redone.filter(|_| !gone.is_empty()) {
            let taken = self.past.taken(role, &self.own_steps(&[]), (before.from, before.to));
            gone = missing(gone, letters(&taken));
        }
        if !gone.is_empty() {
            return None;
        }
        let mut lost = missing(letters(&then.text), letters(&now.text));
        if whose != Whose::Clear && !lost.is_empty() {
            // One that was there up to the press was lost by its entry alone.
            lost = missing(lost, letters(&self.past.ahead_of(role, before, &now).text));
        }
        if !lost.is_empty() {
            leave_out(&mut then, &now, lost);
        }
        // A page between two batches that came at once had cells that only the
        // second put right.
        let sound = whose == Whose::Clear || self.keeps_grids(before.from, before.to, &then);
        let differs = now != then && sound && self.has_room_for(before.from, &now, &then);
        differs.then_some((now, then))
    }

    /// Whether an undo, or redo, of the edit `of` would change something though
    /// nothing is left of its entry. Other people's undos and redos can empty it
    /// for want of knowing what else is to follow. What was there when the same
    /// edits stood tells what it still has to do.
    pub(super) fn has_more(&self, of: &[(u64, u64)], replayed: Replayed) -> bool {
        let role = self.role_for(of, replayed);
        let redone = (replayed == Replayed::Redo).then_some(&role);
        let before = self.when_same_edits(&role, of, redone, true, &mut Looked::default());
        before.is_some_and(|(b, whose)| self.differs(&role, (&b, whose), redone).is_some())
    }

    pub(super) fn emptied_has_more(&self, replayed: Replayed) -> bool {
        self.history.emptied(replayed).any(|(id, of)| self.page_has_more(id, replayed) || self.has_more(of, replayed))
    }

    /// Whether the document stays balanced with `then` in place of `now`, which
    /// is at `from`.
    fn has_room_for(&self, from: usize, now: &Content, then: &Content) -> bool {
        let ((up, _), (then_up, low)) = (now.depths(), then.depths());
        up == then_up && self.depth_at(from) as isize + low >= 0
    }

    /// Make `now`, the text at `from`, into `then`. Returns the steps, and what
    /// takes them back in the entry of an undo or redo.
    fn restore(
        &mut self,
        from: usize,
        now: &Content,
        then: &Content,
        replayed: Replayed,
    ) -> (Vec<Step>, Vec<Entry>) {
        let mut steps = Vec::new();
        let mut entries = Vec::new();
        let (author, time) = (self.local_author, self.last_time);
        for (mut cs, moved) in self.text_changes(from, now, then) {
            let step = Step::Replace(cs.clone());
            let next = self.collab.next_step();
            let worn = match replayed {
                Replayed::Undo => self.styles_to_redo(&step),
                Replayed::Redo => self.styles_to_undo(&step),
            };
            entries.extend(worn.into_iter().map(|s| Entry::restoring(s, next)));
            let serial = self.collab.next_replace_serial();
            self.collab.name_deleted(&mut cs);
            cs.names.back = self.collab.moved_names(&moved);
            moved.iter().for_each(|half| self.collab.note_moved(serial, half.clone()));
            let applied = self.apply_change(&cs, author, true);
            self.push_log_replace(&applied, author, time);
            let mut back = applied.invert();
            back.fill_insert_author(author);
            entries.push(Entry::new(Step::Replace(back), Some(serial), moved));
            self.collab.unconfirmed.push(Step::Replace(applied.clone()));
            steps.push(Step::Replace(applied));
        }
        let mut styles = Vec::new();
        for (at, block) in &then.blocks {
            self.block_differences(from + at, block, &mut styles);
        }
        let there = self.authors.project_styled(from, from + then.text.len());
        style_differences(from, &there, &then.runs, &mut styles);
        for step in styles {
            entries.push(match (&step, replayed) {
                (Step::MarkAttr { from, to, key, value, prev }, Replayed::Undo) => Entry::from(Step::MarkAttr {
                    from: *from,
                    to: *to,
                    key: key.clone(),
                    value: prev.first().and_then(|p| p.1.clone()),
                    prev: vec![(to - from, value.clone())],
                }),
                (Step::MarkAttr { .. }, Replayed::Redo) => Entry::from(step.clone()),
                _ => Entry::from(step.invert()),
            });
            let step = self.apply_step_remote(step, author);
            self.collab.unconfirmed.push(step.clone());
            steps.push(step);
        }
        (steps, entries)
    }

    /// The changes that make `now`, the text at `from`, into the text of `then`,
    /// and what of each one's text another of them moves.
    ///
    /// The first takes out the letters that `then` has somewhere else, and the
    /// last ones put them in there by the names they were taken by. So whoever
    /// deletes one of them meanwhile, or has and undoes it later, still means the
    /// same letter.
    fn text_changes(&mut self, from: usize, now: &Content, then: &Content) -> Vec<(ChangeSet, Vec<Moved>)> {
        let Some(runs) = moved_runs(now, then) else { return Vec::new() };
        let mut len = self.doc.len();
        let mut out = Vec::new();
        let mut at = 0;
        let mut halves = Vec::new();
        for r in &runs {
            halves.push(Moved { id: self.history.next_move(), unit: 0, at, len: r.len });
            at += r.len;
        }
        if at > 0 {
            out.push((taking(from, &runs, len), halves.clone()));
            len -= at;
        }
        let mut placed: Vec<(&Run, &Moved)> = runs.iter().zip(&halves).collect();
        placed.sort_by_key(|(r, _)| r.to);
        let (mut now, mut rest) = (now.clone(), then.clone());
        runs.iter().rev().for_each(|r| now.splice(r.from, r.len, &Content::default()));
        placed.iter().rev().for_each(|(r, _)| rest.splice(r.to, r.len, &Content::default()));
        out.extend(difference(from, &now, &rest, len).map(|cs| (cs, Vec::new())));
        len = len + rest.text.len() - now.text.len();
        for (r, half) in placed {
            let to = r.to + r.len;
            let mut sections = Vec::new();
            push_kept(&mut sections, from + r.to);
            let text = String::from_utf16_lossy(&then.text[r.to..to]);
            push_replace(&mut sections, 0, &text, Some(authors_in(&then.runs, r.to, to)));
            push_kept(&mut sections, len - from - r.to);
            let put = ChangeSet { sections, names: Default::default() };
            out.push((put, vec![Moved { at: 0, ..half.clone() }]));
            len += r.len;
        }
        out
    }

    /// The steps that make the block that opens at `open` into `block`.
    fn block_differences(&self, open: usize, block: &BlockMeta, out: &mut Vec<Step>) {
        let kind = self.blocks.kind_at(open).unwrap_or(PARAGRAPH);
        if kind != block.kind {
            out.push(Step::Block { open_pos: open, kind: block.kind, prev: kind });
        }
        let empty = BlockAttrs::new();
        let there = self.blocks.attrs_at(open).unwrap_or(&empty);
        let keys: std::collections::BTreeSet<&String> = there.keys().chain(block.attrs.keys()).collect();
        for key in keys.into_iter().filter(|k| attr::of_document(k).is_none()) {
            let (value, prev) = (block.attrs.get(key), there.get(key));
            if value != prev {
                let [value, prev] = [value, prev].map(|v| v.map(|v| v.to_string()));
                out.push(Step::BlockAttr { open_pos: open, key: key.clone(), value, prev });
            }
        }
    }
}

/// The steps that give the text at `from`, which has the marks `there`, those
/// of `want`.
fn style_differences(from: usize, there: &[StyledRun], want: &[StyledRun], out: &mut Vec<Step>) {
    let (mut there, mut want) = (there.iter().cloned(), want.iter().cloned());
    let (mut a, mut b) = (there.next(), want.next());
    let mut at = from;
    while let (Some(x), Some(y)) = (&mut a, &mut b) {
        let len = x.len.min(y.len);
        let to = at + len;
        for mark in Marks::BITS {
            let on = y.marks & mark != 0;
            if on != (x.marks & mark != 0) {
                out.push(Step::Mark { from: at, to, mark, on, prev: vec![(len, !on)] });
            }
        }
        let empty = BTreeMap::new();
        let (had, wants) = (x.attrs.as_deref().unwrap_or(&empty), y.attrs.as_deref().unwrap_or(&empty));
        let keys: std::collections::BTreeSet<&String> = had.keys().chain(wants.keys()).collect();
        for key in keys {
            let (value, prev) = (wants.get(key).cloned(), had.get(key).cloned());
            if value != prev {
                out.push(Step::MarkAttr { from: at, to, key: key.clone(), value, prev: vec![(len, prev)] });
            }
        }
        at = to;
        x.len -= len;
        y.len -= len;
        if x.len == 0 {
            a = there.next();
        }
        if y.len == 0 {
            b = want.next();
        }
    }
}

/// The letters of a text, in their own order.
fn letters(text: &[u16]) -> Vec<char> {
    let text = String::from_utf16_lossy(text);
    let mut letters: Vec<char> = text.chars().filter(|&c| !is_token(c)).collect();
    letters.sort_unstable();
    letters
}

/// The `letters` that are not `there`, or not as often.
fn missing(letters: Vec<char>, there: Vec<char>) -> Vec<char> {
    let mut there = there.into_iter().peekable();
    let is_missing = |c: &char| {
        while there.next_if(|t| t < c).is_some() {}
        there.next_if_eq(c).is_none()
    };
    letters.into_iter().filter(is_missing).collect()
}

/// Take the letters `lost` out of `then`, which has more of each than `now`. Of
/// several that are the same it is one that is not in its place in `now`.
fn leave_out(then: &mut Content, now: &Content, lost: Vec<char>) {
    let mut left: HashMap<char, usize> = HashMap::new();
    lost.into_iter().for_each(|c| *left.entry(c).or_default() += 1);
    let (old, new) = (glyphs(now), glyphs(then));
    let mut stays = kept(&old, &new).into_iter().map(|p| p.1).peekable();
    let mut out: Vec<(usize, usize)> = Vec::new();
    for (j, (at, g)) in new.iter().enumerate() {
        if stays.next_if_eq(&j).is_some() {
            continue;
        }
        let Some(n) = left.get_mut(&g.c).filter(|n| **n > 0) else { continue };
        *n -= 1;
        let end = at + g.c.len_utf16();
        match out.last_mut().filter(|o| o.1 == *at) {
            Some(last) => last.1 = end,
            None => out.push((*at, end)),
        }
    }
    out.iter().rev().for_each(|&(from, to)| then.splice(from, to - from, &Content::default()));
}

/// Letters at `from` of one text and at `to` of another.
struct Run {
    from: usize,
    to: usize,
    len: usize,
}

/// The letters of `now` that `then` has somewhere else, in the order of `now`.
/// `None` if they are in too many pieces, or take too long to find.
fn moved_runs(now: &Content, then: &Content) -> Option<Vec<Run>> {
    let (old, new) = (glyphs(now), glyphs(then));
    let mut free: Vec<bool> = old.iter().map(|g| !is_token(g.1.c)).collect();
    let mut wanted: Vec<bool> = new.iter().map(|g| !is_token(g.1.c)).collect();
    for (i, j) in kept(&old, &new) {
        (free[i], wanted[j]) = (false, false);
    }
    let mut runs = Vec::new();
    let mut looked_at = 0usize;
    let mut j = 0;
    while j < new.len() {
        // Most of a long text is where it was, or all of it where only formats
        // changed.
        if !wanted[j] {
            j += 1;
            continue;
        }
        let same = |i: usize, j: usize| {
            free.get(i) == Some(&true) && wanted.get(j) == Some(&true) && old[i].1 == new[j].1
        };
        let run = |i: usize| (0..).take_while(|n| same(i + n, j + n)).count();
        looked_at += old.len();
        let mut best: Option<(usize, usize)> = None;
        for i in (0..old.len()).filter(|&i| same(i, j)) {
            let n = run(i);
            looked_at += n;
            if looked_at > MAX_LOOKED_AT {
                return None;
            }
            if best.map_or(true, |b| n > b.0) {
                best = Some((n, i));
            }
        }
        if looked_at > MAX_LOOKED_AT {
            return None;
        }
        let Some((n, i)) = best else {
            j += 1;
            continue;
        };
        if runs.len() == MAX_MOVED {
            return None;
        }
        free[i..i + n].fill(false);
        let last = &old[i + n - 1];
        runs.push(Run { from: old[i].0, to: new[j].0, len: last.0 + last.1.c.len_utf16() - old[i].0 });
        j += n;
    }
    // A paragraph that is somewhere else goes there with its tokens, or an entry
    // of somebody who had moved it would put in new ones around nothing.
    let around = |text: &[(usize, Glyph)], from: usize, len: usize| -> Option<(usize, usize)> {
        let at = |place: usize| text.binary_search_by_key(&place, |g| g.0).ok();
        let (open, close) = (at(from.checked_sub(1)?)?, at(from + len)?);
        let whole = text[open].1.c == SENTINEL_OPEN && text[close].1.c == SENTINEL_CLOSE;
        whole.then_some((open, close))
    };
    for r in &mut runs {
        let (Some(a), Some(b)) = (around(&old, r.from, r.len), around(&new, r.to, r.len)) else { continue };
        if old[a.0].1 == new[b.0].1 && old[a.1].1 == new[b.1].1 {
            *r = Run { from: r.from - 1, to: r.to - 1, len: r.len + 2 };
        }
    }
    runs.sort_by_key(|r| r.from);
    Some(runs)
}

/// The change to a document of `len` units that takes out `runs`, which count
/// from `from`.
fn taking(from: usize, runs: &[Run], len: usize) -> ChangeSet {
    let mut sections = Vec::new();
    let mut at = 0;
    for r in runs {
        push_kept(&mut sections, from + r.from - at);
        push_replace(&mut sections, r.len, "", None);
        at = from + r.from + r.len;
    }
    push_kept(&mut sections, len - at);
    ChangeSet { sections, names: Default::default() }
}

fn push_kept(sections: &mut Vec<Section>, len: usize) {
    if len > 0 {
        sections.push(Section::Retain(len));
    }
}

fn push_replace(sections: &mut Vec<Section>, gone: usize, insert: &str, spans: Option<Vec<(usize, AuthorId)>>) {
    if let (Some(Section::Replace { del_len_u16, .. }), "") = (sections.last_mut(), insert) {
        *del_len_u16 += gone;
        return;
    }
    sections.push(Section::Replace {
        insert: insert.to_string(),
        ins_len_u16: insert.encode_utf16().count(),
        deleted: String::new(),
        del_len_u16: gone,
        deleted_spans: Vec::new(),
        insert_spans: spans,
    });
}

/// The change to a document of `len` units that makes `now`, the text at
/// `from`, into the text of `then`. `None` if they have the same.
fn difference(from: usize, now: &Content, then: &Content, len: usize) -> Option<ChangeSet> {
    let (old, new) = (glyphs(now), glyphs(then));
    let mut pairs = kept(&old, &new);
    if pairs.len() == old.len() && pairs.len() == new.len() {
        return None;
    }
    pairs.push((old.len(), new.len()));
    let place = |glyphs: &[(usize, Glyph)], i: usize, all: usize| glyphs.get(i).map_or(all, |g| g.0);
    let mut sections = Vec::new();
    let mut stays = from;
    let (mut i, mut j) = (0, 0);
    for (a, b) in pairs {
        if i < a || j < b {
            let (s, e) = (place(&old, i, now.text.len()), place(&old, a, now.text.len()));
            let (p, q) = (place(&new, j, then.text.len()), place(&new, b, then.text.len()));
            push_kept(&mut sections, std::mem::take(&mut stays));
            let spans = (p < q).then(|| authors_in(&then.runs, p, q));
            push_replace(&mut sections, e - s, &String::from_utf16_lossy(&then.text[p..q]), spans);
        }
        stays += old.get(a).map_or(0, |g| g.1.c.len_utf16());
        (i, j) = (a + 1, b + 1);
    }
    push_kept(&mut sections, stays + len - from - now.text.len());
    Some(ChangeSet { sections, names: Default::default() })
}

/// The characters of `old` that stay as those of `new`, by their places in the
/// lists.
fn kept(old: &[(usize, Glyph)], new: &[(usize, Glyph)]) -> Vec<(usize, usize)> {
    let same = |a: &(usize, Glyph), b: &(usize, Glyph)| a.1 == b.1;
    let start = old.iter().zip(new).take_while(|(a, b)| same(a, b)).count();
    let rest = old.len().min(new.len()) - start;
    let end = old.iter().rev().zip(new.iter().rev()).take(rest).take_while(|(a, b)| same(a, b)).count();
    let (old_end, new_end) = (old.len() - end, new.len() - end);
    let between = in_common(&old[start..old_end], &new[start..new_end]);
    let mut out: Vec<_> = (0..start).map(|i| (i, i)).collect();
    out.extend(between.into_iter().map(|p| (p.0 + start, p.1 + start)));
    out.extend((0..end).map(|i| (old_end + i, new_end + i)));
    out
}

/// Each character with its place.
fn glyphs(content: &Content) -> Vec<(usize, Glyph)> {
    let mut blocks = content.blocks.iter().peekable();
    let mut runs = content.runs.iter();
    let (mut author, mut run_end) = (0, 0usize);
    let mut at = 0usize;
    let text = String::from_utf16_lossy(&content.text);
    let glyph = |c: char| {
        while at >= run_end {
            let Some(r) = runs.next() else { break };
            (author, run_end) = (r.author, run_end + r.len);
        }
        let kind = blocks.next_if(|b| b.0 == at).map(|b| b.1.kind);
        let here = at;
        at += c.len_utf16();
        (here, Glyph { c, author, kind })
    };
    text.chars().map(glyph).collect()
}

fn authors_in(runs: &[StyledRun], from: usize, to: usize) -> Vec<(usize, AuthorId)> {
    let mut out = Vec::new();
    let mut at = 0usize;
    for r in runs {
        let (s, e) = (from.max(at), to.min(at + r.len));
        if s < e {
            crate::change::push_span(&mut out, e - s, r.author);
        }
        at += r.len;
    }
    out
}

/// The characters of `a` that stay as those of `b`: as much text as can, since a
/// peer may be typing in it, and then as many tokens.
fn in_common(a: &[(usize, Glyph)], b: &[(usize, Glyph)]) -> Vec<(usize, usize)> {
    let (n, m) = (a.len(), b.len());
    if n == 0 || m == 0 || n.saturating_mul(m) > MAX_COMPARED {
        return Vec::new();
    }
    let worth = |g: &Glyph| if is_token(g.c) { 1u32 } else { 16 };
    let at = |i: usize, j: usize| i * (m + 1) + j;
    // The most worth that the rest from here on can have in common.
    let mut best = vec![0u32; (n + 1) * (m + 1)];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            let skip = best[at(i + 1, j)].max(best[at(i, j + 1)]);
            let both = if a[i].1 == b[j].1 { best[at(i + 1, j + 1)] + worth(&a[i].1) } else { 0 };
            best[at(i, j)] = skip.max(both);
        }
    }
    let (mut i, mut j) = (0usize, 0usize);
    let mut out = Vec::new();
    while i < n && j < m {
        if a[i].1 == b[j].1 && best[at(i, j)] == best[at(i + 1, j + 1)] + worth(&a[i].1) {
            out.push((i, j));
            (i, j) = (i + 1, j + 1);
        } else if best[at(i + 1, j)] >= best[at(i, j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runs(now: &str, then: &str) -> Option<Vec<(usize, usize, usize)>> {
        let content = |text: &str| Content { text: text.encode_utf16().collect(), ..Content::default() };
        let runs = moved_runs(&content(now), &content(then))?;
        Some(runs.iter().map(|r| (r.from, r.to, r.len)).collect())
    }

    #[test]
    fn a_long_text_that_changed_places_is_found() {
        let mut seed = 1u32;
        let mut text = |first: u8| -> String {
            let mut letter = || {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                char::from(first + (seed >> 16) as u8 % 26)
            };
            (0..60_000).map(|_| letter()).collect()
        };
        let (one, other) = (text(b'a'), text(b'A'));
        let n = one.len();
        assert_eq!(runs(&[&*one, &other].concat(), &[&*other, &one].concat()), Some(vec![(0, n, n), (n, 0, n)]));
    }

    /// As long as an undo may compare. It took a minute, and four times as long
    /// for a text twice as long.
    #[test]
    fn one_letter_over_and_over_is_not_compared_by_the_square() {
        let line = "a".repeat(MAX_TEXT - 2);
        let start = std::time::Instant::now();
        assert_eq!(runs(&format!("x{line}y"), &format!("y{line}x")), None);
        assert!(start.elapsed().as_secs() < 20, "{:?}", start.elapsed());
        let short = "a".repeat(3000);
        let moved = runs(&format!("x{short}y"), &format!("y{short}x")).unwrap();
        assert_eq!(moved, [(0, 3001, 1), (1, 1, 3000), (3001, 0, 1)]);
    }
}
