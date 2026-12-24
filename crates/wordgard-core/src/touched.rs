//! What text a caller has not looked at since it last asked, so an index
//! kept outside the core (comment anchors, suggestions) can update itself
//! from the part of the document that changed instead of rescanning it all.
use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};

/// `(from, old_len, new_len)`: text `[from, from + old_len)` became
/// `[from, from + new_len)`. Text outside kept its content, marks and valued
/// marks, and a block whose open token is outside kept its kind and attributes.
pub type TextSplice = (usize, usize, usize);

/// Every edit since the last question folds into one entry, so an entry ends
/// only when someone asks. This is how many questions back an asker may be.
const MAX_ENTRIES: usize = 64;

/// Shared by every document in the process, so a number taken from one
/// document is older than anything a document loaded later has recorded.
static NEXT_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_seq() -> u64 {
    NEXT_SEQ.fetch_add(1, Ordering::Relaxed)
}

pub(crate) struct TouchLog {
    /// `seq` before the first entry.
    base: u64,
    entries: VecDeque<(u64, TextSplice)>,
    /// Someone asked since the last entry was written, so the next edit
    /// starts a new one.
    asked: Cell<bool>,
}

impl TouchLog {
    pub(crate) fn new() -> Self {
        TouchLog {
            base: next_seq(),
            entries: VecDeque::new(),
            asked: Cell::new(true),
        }
    }

    pub(crate) fn push(&mut self, splice: TextSplice) {
        if let (false, Some(last)) = (self.asked.get(), self.entries.back_mut()) {
            last.1 = compose(last.1, splice);
            return;
        }
        self.asked.set(false);
        self.entries.push_back((next_seq(), splice));
        if self.entries.len() > MAX_ENTRIES {
            if let Some((seq, _)) = self.entries.pop_front() {
                self.base = seq;
            }
        }
    }

    pub(crate) fn since(&self, seq: u64) -> (u64, Option<TextSplice>) {
        self.asked.set(true);
        let now = self.entries.back().map_or(self.base, |e| e.0);
        let known = seq == self.base || self.entries.iter().any(|e| e.0 == seq);
        let splice = known.then(|| {
            self.entries
                .iter()
                .filter(|e| e.0 > seq)
                .map(|e| e.1)
                .reduce(compose)
                .unwrap_or((0, 0, 0))
        });
        (now, splice)
    }
}

/// `a`, then `b` over the text `a` left, as one splice that covers both.
pub(crate) fn compose(a: TextSplice, b: TextSplice) -> TextSplice {
    let (first, old_len, new_len) = a;
    let (at, del, ins) = b;
    let lo = first.min(at);
    // At or past the end of `a`'s new text, so mapping it back to the
    // positions before `a` undoes only `a`'s length change.
    let hi = (first + new_len).max(at + del);
    (lo, hi - new_len + old_len - lo, hi - lo - del + ins)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_between_two_questions_are_one_splice() {
        let mut log = TouchLog::new();
        let (start, none) = log.since(0);
        assert_eq!(none, None, "0 is no document's number");
        log.push((10, 0, 3));
        log.push((2, 4, 0));
        let (mid, s) = log.since(start);
        assert_eq!(s, Some((2, 8, 7)));
        assert_eq!(log.since(mid), (mid, Some((0, 0, 0))));
        log.push((0, 1, 1));
        assert_eq!(log.since(mid).1, Some((0, 1, 1)));
        assert_eq!(log.since(start).1, Some((0, 10, 9)));
    }

    #[test]
    fn a_question_from_too_long_ago_or_another_document_has_no_answer() {
        let mut log = TouchLog::new();
        let (start, _) = log.since(0);
        for _ in 0..=MAX_ENTRIES {
            log.push((0, 0, 1));
            log.since(0);
        }
        assert_eq!(log.since(start).1, None);
        let (now, _) = log.since(start);
        assert_eq!(TouchLog::new().since(now).1, None);
    }
}
