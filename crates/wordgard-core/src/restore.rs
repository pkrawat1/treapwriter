//! The editor's side of [`crate::past`]: noting what each change is about to
//! take away, and putting right what an undo or redo beside other people's
//! edits left different from the last time the same edits stood.

use std::sync::Arc;

use super::*;
use crate::past::{Before, Content, Own, Role, What};

/// Longest text put right, so that an undo of a change all over a long document
/// does not compare all of it.
const MAX_TEXT: usize = 1 << 18;
/// Most cells of the table that compares two texts.
const MAX_COMPARED: usize = 1 << 21;

/// The last are steps that an undo or redo is about to be made of, so that there
/// is something left of them.
struct OwnSteps<'a>(&'a CollabClient, &'a History, &'a [(u64, u64)]);

impl Own for OwnSteps<'_> {
    fn number(&self, id: u64) -> Option<u64> {
        self.0.number_sent(id)
    }

    fn settled(&self, id: u64) -> bool {
        self.1.settled(id) && !self.2.iter().any(|r| (r.0..r.1).contains(&id))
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

impl Editor {
    fn content(&self, from: usize, to: usize) -> Content {
        let mut blocks = Vec::new();
        self.blocks.each_in_range(from, to, &mut |pos, b| blocks.push((pos - from, b.clone())));
        Content {
            text: self.doc.raw(from, to).encode_utf16().collect(),
            runs: self.authors.project_styled(from, to),
            blocks,
        }
    }

    /// `[from, to)` is about to be changed into `new` units.
    pub(super) fn keep_past(&mut self, from: usize, to: usize, new: usize, what: What) {
        let old = if from < to { self.content(from, to) } else { Content::default() };
        self.past.record(self.collab.next_id(), from, old, new, what);
    }

    pub(super) fn set_bit(&mut self, from: usize, to: usize, bit: u8, on: bool) {
        self.keep_past(from, to, to - from, What::Look);
        self.authors.set_bit(from, to, bit, on);
    }

    pub(super) fn set_mark_value(&mut self, from: usize, to: usize, key: &str, value: Option<&str>) {
        self.keep_past(from, to, to - from, What::Look);
        self.authors.set_attr(from, to, key, value);
    }

    pub(super) fn set_kind_at(&mut self, open: usize, kind: BlockKind) {
        self.keep_past(open, open + 1, 1, What::Look);
        self.blocks.set_kind(open, kind);
    }

    /// The numbers of the steps on the unconfirmed list are other ones than
    /// before.
    pub(super) fn renumbered(&mut self) {
        let ahead = self.collab.next_id().wrapping_sub(self.collab.next_step());
        self.history.keep_numbers(ahead);
    }

    /// Put right what the undo or redo with `role`, which has just been made,
    /// left different from when the same edits stood last. Returns the steps.
    pub(super) fn put_right(&mut self, role: &Arc<Role>) -> Vec<Step> {
        let replayed = match &**role {
            Role::Undo(_) => Replayed::Undo,
            _ => Replayed::Redo,
        };
        let Some(of) = role.of().filter(|_| self.history_rebased) else {
            return Vec::new();
        };
        let on_top = self.history.top_edit(replayed) == Some(&of.ranges);
        let mut steps = self.put_right_as(role, replayed, on_top);
        for owed in self.past.owed().iter().rev().filter(|o| !Arc::ptr_eq(o, role)) {
            steps.extend(self.put_right_as(owed, replayed, on_top));
        }
        self.history.settle();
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
        for role in roles {
            all.extend(self.put_right(&role));
        }
        all
    }

    /// `on_top` says that the last entry of the stack that `replayed` adds to
    /// takes the undo or redo back, and is to take this back too.
    fn put_right_as(&mut self, role: &Arc<Role>, replayed: Replayed, on_top: bool) -> Vec<Step> {
        let own = OwnSteps(&self.collab, &self.history, &[]);
        let Some(before) = self.past.same_edits(role, &own) else {
            return Vec::new();
        };
        self.past.paid(role);
        let Some((now, then)) = self.differs(&before, on_top) else {
            return Vec::new();
        };
        let grown = then.text.len() as isize - now.text.len() as isize;
        let scope = self.repair_scope_around(before.from, before.to, grown);
        let (mut steps, entries) = self.restore(before.from, &now, &then, replayed);
        match on_top {
            true => self.history.add_to_top(&steps, entries, replayed),
            false => self.history.rebase_over(&steps),
        }
        // What stands around it need not be what stood there then.
        steps.extend(self.repair_structure(scope));
        steps
    }

    /// The text of `before` as it is and as it was, if it is to be put right.
    fn differs(&self, before: &Before, on_top: bool) -> Option<(Content, Content)> {
        if before.to > self.doc.len() || before.to - before.from > MAX_TEXT {
            return None;
        }
        let now = self.content(before.from, before.to);
        let then = self.past.content(before, &now);
        // Without an entry to give it back, no text may go.
        let allowed = (on_top || !loses_text(&now, &then)) && !(before.unsure && loses_text(&then, &now));
        let differs = now != then && allowed && self.has_room_for(before.from, &now, &then);
        differs.then_some((now, then))
    }

    /// Whether an undo, or redo, of the edit `of` would change something though
    /// nothing is left of its entry. Other people's undos and redos can empty it
    /// for want of knowing what else is to follow. What was there when the same
    /// edits stood tells what it still has to do.
    pub(super) fn has_more(&self, of: &[(u64, u64)], replayed: Replayed) -> bool {
        let role = self.role_for(of, replayed);
        let own = OwnSteps(&self.collab, &self.history, of);
        let before = self.past.same_edits(&role, &own);
        before.is_some_and(|b| self.differs(&b, true).is_some())
    }

    pub(super) fn emptied_has_more(&self, replayed: Replayed) -> bool {
        self.history.emptied(replayed).any(|of| self.has_more(of, replayed))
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
        if let Some(mut cs) = difference(from, now, then, self.doc.len()) {
            let step = Step::Replace(cs.clone());
            let next = self.collab.next_step();
            let worn = match replayed {
                Replayed::Undo => self.styles_to_redo(&step),
                Replayed::Redo => self.styles_to_undo(&step),
            };
            entries.extend(worn.into_iter().map(|s| Entry::restoring(s, next)));
            let serial = self.collab.next_replace_serial();
            self.collab.name_deleted(&mut cs);
            let applied = self.apply_change(&cs, author, true);
            self.push_log_replace(&applied, author, time);
            let mut back = applied.invert();
            back.fill_insert_author(author);
            entries.push(Entry::new(Step::Replace(back), Some(serial), Vec::new()));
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

    /// The steps that make the block that opens at `open` into `block`.
    fn block_differences(&self, open: usize, block: &BlockMeta, out: &mut Vec<Step>) {
        let kind = self.blocks.kind_at(open).unwrap_or(PARAGRAPH);
        if kind != block.kind {
            out.push(Step::Block { open_pos: open, kind: block.kind, prev: kind });
        }
        let empty = BTreeMap::new();
        let there = self.blocks.attrs_at(open).unwrap_or(&empty);
        let keys: std::collections::BTreeSet<&String> = there.keys().chain(block.attrs.keys()).collect();
        for key in keys {
            let (value, prev) = (block.attrs.get(key).cloned(), there.get(key).cloned());
            if value != prev {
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

/// Whether a letter of `now` is not in `then`.
fn loses_text(now: &Content, then: &Content) -> bool {
    let letters = |c: &Content| {
        let text = String::from_utf16_lossy(&c.text);
        let mut letters: Vec<char> = text.chars().filter(|&c| !crate::past::is_token(c)).collect();
        letters.sort_unstable();
        letters
    };
    let mut there = letters(then).into_iter();
    letters(now).into_iter().any(|c| !there.any(|t| t == c))
}

/// The change to a document of `len` units that makes `now`, the text at
/// `from`, into the text of `then`. `None` if they have the same.
fn difference(from: usize, now: &Content, then: &Content, len: usize) -> Option<ChangeSet> {
    let (old, new) = (glyphs(now), glyphs(then));
    let same = |a: &(usize, Glyph), b: &(usize, Glyph)| a.1 == b.1;
    let start = old.iter().zip(&new).take_while(|(a, b)| same(a, b)).count();
    let rest = old.len().min(new.len()) - start;
    let end = old.iter().rev().zip(new.iter().rev()).take(rest).take_while(|(a, b)| same(a, b)).count();
    let (old_end, new_end) = (old.len() - end, new.len() - end);
    if start == old_end && start == new_end {
        return None;
    }
    let mut pairs = in_common(&old[start..old_end], &new[start..new_end]);
    pairs.iter_mut().for_each(|p| *p = (p.0 + start, p.1 + start));
    pairs.push((old_end, new_end));

    let place = |glyphs: &[(usize, Glyph)], i: usize, all: usize| glyphs.get(i).map_or(all, |g| g.0);
    let mut sections = Vec::new();
    let mut kept = from + place(&old, start, now.text.len());
    let (mut i, mut j) = (start, start);
    for (a, b) in pairs {
        if i < a || j < b {
            let (s, e) = (place(&old, i, now.text.len()), place(&old, a, now.text.len()));
            let (p, q) = (place(&new, j, then.text.len()), place(&new, b, then.text.len()));
            if kept > 0 {
                sections.push(Section::Retain(std::mem::take(&mut kept)));
            }
            sections.push(Section::Replace {
                insert: String::from_utf16_lossy(&then.text[p..q]),
                ins_len_u16: q - p,
                deleted: String::new(),
                del_len_u16: e - s,
                deleted_spans: Vec::new(),
                insert_spans: (p < q).then(|| authors_in(&then.runs, p, q)),
            });
        }
        if a < old_end {
            kept += old[a].1.c.len_utf16();
        }
        (i, j) = (a + 1, b + 1);
    }
    kept += len - from - place(&old, old_end, now.text.len());
    if kept > 0 {
        sections.push(Section::Retain(kept));
    }
    Some(ChangeSet { sections, names: Default::default() })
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
    let worth = |g: &Glyph| if crate::past::is_token(g.c) { 1u32 } else { 16 };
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
