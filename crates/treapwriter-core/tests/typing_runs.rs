//! People who type at one place at one time each get their words whole.
//!
//! A word leaves its client in several batches, and a peer's text may come to
//! the same place between any two of them. Which of the two goes first was
//! once decided anew for each batch, by which reached the server first, so the
//! rest of a word could end up behind the peer's text.

use proptest::prelude::*;
use treapwriter_core::names::Stood;
use treapwriter_core::{AuthorId, Batch, CollabServer, Editor, Step};

const INITIAL: &str = "x";
const INIT_AUTHOR: AuthorId = 100;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Do {
    /// Type a letter at the caret, or a line break.
    Key(char),
    Backspace,
    Undo,
    Redo,
    /// Hear what the server has.
    Pull,
    /// Send what is not sent yet, after what the server has that is new.
    Push,
}
use Do::*;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Client {
    New,
    /// One that keeps no typing together, as they all were. Its batches have
    /// two authors in turn, so none goes on behind text of its own.
    Old,
    /// It types suggestions.
    Suggesting,
}

struct Person {
    e: Editor,
    client: Client,
    author: AuthorId,
    caret: usize,
    /// What they have typed and not taken back, and the same after each undo
    /// and redo they could make.
    run: String,
    undone: Vec<String>,
    done: Vec<String>,
}

impl Person {
    fn new(i: usize, client: Client) -> Self {
        let mut e = Editor::new();
        e.load(INITIAL, INIT_AUTHOR);
        let caret = e.len() - 1;
        let author = 2 * i as AuthorId + 1;
        Person { e, client, author, caret, run: String::new(), undone: vec![], done: vec![] }
    }

    fn edit(&mut self, from: usize, to: usize, text: &str) {
        let was = self.e.len();
        self.e.begin_undo_group();
        self.e.apply_edit(from, to, text, self.author, 0.0, None);
        self.caret = to + self.e.len() - was;
        if self.client == Client::Suggesting && !text.is_empty() {
            let id = format!("s{}:{}", self.author, self.author);
            self.e.set_mark_attr(from, self.caret, "ins", Some(&id), self.author, 0.0);
        }
        self.e.end_undo_group();
        self.undone.clear();
        self.done.push(self.run.clone());
    }

    fn receive(&mut self, batch: Batch, own: bool) {
        let since = self.e.change_seq();
        let after = self.e.collab_receive(batch, own, &[self.caret])[0];
        self.caret = match self.client {
            Client::Old => after,
            _ => self.e.map_carets(&[self.caret], since, self.author).unwrap()[0],
        };
    }

    fn act(&mut self, what: Do, server: &mut Server, i: usize) {
        match what {
            Key(c) => {
                self.edit(self.caret, self.caret, &c.to_string());
                self.run.push(c);
            }
            Backspace => {
                if let Some(c) = self.run.chars().next_back() {
                    // A line break is two units in the document.
                    let len = if c == '\n' { 2 } else { c.len_utf16() };
                    // The caret of an old one may be behind a peer's text.
                    let before = self.e.text_content(self.caret - len, self.caret);
                    if self.client == Client::Old && before != c.to_string() {
                        return;
                    }
                    self.edit(self.caret - len, self.caret, "");
                    self.run.pop();
                }
            }
            Undo => {
                if let Some(run) = self.done.pop() {
                    self.caret = self.e.undo().expect("something to undo");
                    self.undone.push(std::mem::replace(&mut self.run, run));
                }
            }
            Redo => {
                if let Some(run) = self.undone.pop() {
                    self.caret = self.e.redo().expect("something to redo");
                    self.done.push(std::mem::replace(&mut self.run, run));
                }
            }
            Pull | Push => {
                let batches = server.log.changes_since(self.e.collab_version());
                let from = server.from.len() - batches.len();
                for (nth, batch) in batches.into_iter().enumerate() {
                    self.receive(batch, server.from[from + nth] == i);
                }
                if what == Pull {
                    return;
                }
                if let Some(s) = self.e.collab_sendable() {
                    // What is not sent has to be of no matter to the others.
                    let sent = serde_json::to_string(&s.batch).unwrap();
                    let batch: Batch = serde_json::from_str(&sent).unwrap();
                    assert_eq!(stood(&s.batch), stood(&batch), "a host may send it as it is");
                    server.log.try_receive(s.version, batch).expect("it is up to date");
                    server.from.push(i);
                    if self.client == Client::Old {
                        self.author ^= 1;
                    }
                }
            }
        }
        assert!(self.e.check_invariants());
    }
}

/// The server, and which client each batch is from.
#[derive(Default)]
struct Server {
    log: CollabServer,
    from: Vec<usize>,
}

fn stood(batch: &Batch) -> Vec<&[Stood]> {
    let of_text = batch.changes.iter().filter_map(|step| match step {
        Step::Replace(cs) => Some(&cs.names.stood[..]),
        _ => None,
    });
    of_text.collect()
}

fn text(e: &Editor) -> String {
    let blocks = e.blocks(0, e.block_count()).into_iter();
    blocks.map(|b| b.text).collect::<Vec<_>>().join("\n")
}

/// Everybody does what is in their script, and `order` says whose turn it is.
/// Returns the people once all have heard of everything.
fn play(clients: &[(Client, &[Do])], order: &[usize]) -> Vec<Person> {
    let mut server = Server::default();
    let mut people: Vec<Person> =
        clients.iter().enumerate().map(|(i, c)| Person::new(i, c.0)).collect();
    let mut next = vec![0usize; people.len()];
    for &i in order {
        people[i].act(clients[i].1[next[i]], &mut server, i);
        next[i] += 1;
    }
    for what in [Push, Pull] {
        for (i, p) in people.iter_mut().enumerate() {
            p.act(what, &mut server, i);
        }
    }
    let mut shadow = Editor::new();
    shadow.load(INITIAL, INIT_AUTHOR);
    for batch in server.log.changes_since(0) {
        shadow.collab_receive(batch, false, &[]);
    }
    for p in &people {
        let texts = || format!("{:?} and {:?}, {order:?}", text(&p.e), text(&shadow));
        assert_eq!(p.e.doc_hash(), shadow.doc_hash(), "{}", texts());
    }
    people
}

/// Whether every person's text is in one piece, and their caret behind it.
fn assert_whole(people: &[Person], order: &[usize]) {
    let all = text(&people[0].e);
    for p in people.iter().filter(|p| p.client != Client::Old) {
        assert!(all.contains(&p.run), "{:?} is not whole in {all:?}, {order:?}", p.run);
        let caret = p.caret - p.run.chars().map(|c| if c == '\n' { 2 } else { 1 }).sum::<usize>();
        let since = p.e.text_content(caret, p.caret);
        assert_eq!(since, p.run.replace('\n', ""), "the caret is behind the run, {all:?} {order:?}");
    }
}

/// Every order the turns of people with this many each can come in.
fn orders(left: &mut [usize], so_far: &mut Vec<usize>, each: &mut dyn FnMut(&[usize])) {
    if left.iter().all(|&n| n == 0) {
        return each(so_far);
    }
    for i in 0..left.len() {
        if left[i] > 0 {
            left[i] -= 1;
            so_far.push(i);
            orders(left, so_far, each);
            so_far.pop();
            left[i] += 1;
        }
    }
}

fn in_every_order(clients: &[(Client, &[Do])]) {
    let mut turns: Vec<usize> = clients.iter().map(|c| c.1.len()).collect();
    orders(&mut turns, &mut Vec::new(), &mut |order| assert_whole(&play(clients, order), order));
}

/// `word` in batches, in every way there is, each letter typed on its own.
fn split(word: &str, pulls: bool) -> Vec<Vec<Do>> {
    let last = word.chars().count() - 1;
    let ways = (0..1usize << last).map(|way| {
        let mut script = Vec::new();
        for (i, c) in word.chars().enumerate() {
            script.push(Key(c));
            if i == last || way >> i & 1 == 1 {
                script.push(Push);
                script.extend(Some(Pull).filter(|_| pulls && i < last));
            }
        }
        script
    });
    ways.collect()
}

#[test]
fn two_words_typed_at_one_place_stay_whole() {
    for a in split("123", true) {
        for b in split("ab", true) {
            in_every_order(&[(Client::New, &a), (Client::New, &b)]);
        }
    }
}

#[test]
fn three_words_typed_at_one_place_stay_whole() {
    for a in split("12", false) {
        in_every_order(&[
            (Client::New, &a),
            (Client::New, &[Key('a'), Push, Key('b')]),
            (Client::New, &[Key('A'), Key('B'), Push]),
        ]);
    }
}

#[test]
fn a_word_corrected_as_it_is_typed_stays_whole() {
    let b = [Key('a'), Push, Pull, Key('b'), Push];
    for a in [
        vec![Key('1'), Push, Key('2'), Push, Backspace, Push, Key('3'), Push],
        vec![Key('1'), Key('2'), Push, Backspace, Key('3'), Pull, Key('4')],
        vec![Key('1'), Push, Backspace, Key('2'), Push, Key('3')],
        vec![Key('1'), Push, Backspace, Push, Key('2'), Push, Key('3')],
    ] {
        in_every_order(&[(Client::New, &a), (Client::New, &b)]);
    }
}

#[test]
fn a_word_undone_and_redone_as_it_is_typed_stays_whole() {
    let b = [Key('a'), Push, Pull, Key('b'), Push];
    for a in [
        vec![Key('1'), Push, Key('2'), Push, Undo, Push, Redo, Key('3')],
        vec![Key('1'), Key('2'), Undo, Push, Pull, Redo, Push, Key('3')],
        vec![Key('1'), Key('2'), Push, Undo, Key('3'), Push, Undo, Redo],
        vec![Key('1'), Key('2'), Push, Backspace, Push, Undo, Pull, Key('3')],
        vec![Key('1'), Push, Undo, Undo, Pull, Redo, Push, Key('2')],
    ] {
        in_every_order(&[(Client::New, &a), (Client::New, &b)]);
    }
}

#[test]
fn lines_typed_at_one_place_stay_whole() {
    let a = [Key('1'), Push, Key('\n'), Push, Pull, Key('2'), Push];
    in_every_order(&[(Client::New, &a), (Client::New, &[Key('a'), Push, Pull, Key('b'), Push])]);
    in_every_order(&[(Client::New, &a), (Client::New, &[Key('a'), Key('\n'), Push, Key('b')])]);
}

#[test]
fn words_suggested_at_one_place_stay_whole() {
    for a in split("12", true) {
        for b in split("ab", true) {
            in_every_order(&[(Client::Suggesting, &a), (Client::New, &b)]);
            in_every_order(&[(Client::Suggesting, &a), (Client::Suggesting, &b)]);
        }
    }
}

/// Who types gives their word its place, so one who does not keep theirs whole
/// neither breaks the words of others nor ends up with another document.
#[test]
fn a_word_stays_whole_beside_a_client_that_keeps_none() {
    for a in split("12", true) {
        for b in split("ab", true) {
            in_every_order(&[(Client::New, &a), (Client::Old, &b)]);
        }
    }
}

/// Text taken back whole and typed again stays on its side of the peer's.
#[test]
fn a_word_typed_over_again_keeps_its_place() {
    let a = [Key('1'), Push, Backspace, Key('2')];
    let b = [Pull, Key('a'), Push];
    // The peer has seen the "1" they type behind.
    let order = [0, 0, 1, 1, 1, 0, 0];
    let people = play(&[(Client::New, &a), (Client::New, &b)], &order);
    assert_eq!(text(&people[0].e), "x2a");
}

/// The "3" was deleted right behind where the "2" had been, and only the "2"
/// was known to have been before what the peers typed there.
#[test]
fn text_deleted_beside_other_deleted_text_comes_back_to_the_word() {
    let (a, b) = ([Key('a')], [Key('A')]);
    let c = [Key('1'), Key('2'), Backspace, Key('3'), Backspace, Push, Undo, Key('4')];
    let clients: [(Client, &[Do]); 3] = [(Client::New, &a), (Client::New, &b), (Client::New, &c)];
    in_every_order(&clients);
}

/// The peer's word was in part deleted when the "0" was, and in part typed
/// after that, so the undo has to find its way past both.
#[test]
fn a_letter_brought_back_does_not_split_what_a_peer_typed_since() {
    let a = [Key('0'), Backspace, Pull, Undo];
    let b = [Key('a'), Key('b'), Backspace, Push, Undo, Key('c'), Key('d'), Push];
    in_every_order(&[(Client::New, &a), (Client::New, &b)]);
}

/// "k" stood behind the "b" that went, and still does with the "c" between.
#[test]
fn a_letter_brought_back_goes_ahead_of_what_stood_behind_its_word() {
    let a = [Key('a'), Key('b'), Backspace, Push, Backspace, Key('c'), Pull, Undo, Undo, Key('d')];
    let b = [Key('k'), Push, Undo];
    in_every_order(&[(Client::New, &a), (Client::New, &b)]);
    in_every_order(&[(Client::New, &a), (Client::New, &b[..2]), (Client::New, &[Key('0')])]);
}

/// "a" is undone before the "l" that goes ahead of it is heard of, and is back
/// when the "l" has gone and "01" is behind the two.
#[test]
fn a_letter_undone_before_a_peer_was_heard_comes_back_behind_their_text() {
    let a = [Key('0'), Key('1'), Pull, Undo, Push, Redo, Pull];
    let b = [Key('a'), Pull, Undo, Push, Redo, Push];
    let c = [Key('k'), Push, Key('l'), Push, Undo, Push];
    let order = [2, 2, 1, 0, 1, 2, 2, 2, 0, 1, 1, 2, 1, 0, 0, 0, 0, 1, 0];
    let people = play(&[(Client::New, &a), (Client::New, &b), (Client::New, &c)], &order);
    assert_whole(&people, &order);
}

/// "0" was gone when the peer typed the "a", and "1" goes after that. Only that
/// "1" was the nearer one is not enough for "0" to come back before the "a".
#[test]
fn a_word_undone_and_redone_letter_by_letter_as_a_peer_types_stays_whole() {
    let a = [Key('1'), Key('0'), Push, Undo, Push, Undo, Push, Redo, Redo];
    in_every_order(&[(Client::New, &a), (Client::New, &[Pull, Key('a')])]);
    in_every_order(&[(Client::New, &a), (Client::New, &[Pull, Key('a'), Push, Key('b')])]);
}

/// The undo and the redo of the "0" reach the peer together, and their own "a",
/// undone and redone as well, was ahead of it.
#[test]
fn a_letter_undone_and_redone_in_one_batch_comes_back_to_its_place() {
    let a = [Key('0'), Push, Undo, Pull, Redo, Push, Key('1')];
    let b = [Key('a'), Push, Undo, Push, Redo];
    in_every_order(&[(Client::New, &a), (Client::New, &b)]);
}

/// Two windows of one person have text of one author before either caret, and
/// neither may split what goes on in the other.
#[test]
fn two_windows_of_one_person_go_by_the_order_of_the_server() {
    let mut server = CollabServer::new();
    let mut windows: Vec<Editor> = (0..2).map(|_| Editor::new()).collect();
    windows.iter_mut().for_each(|e| e.load("x", 1));
    let [a, b] = &mut windows[..] else { unreachable!() };
    a.apply_edit(2, 2, "1", 1, 0.0, None);
    let first = a.collab_sendable().unwrap();
    server.try_receive(first.version, first.batch.clone()).unwrap();
    a.collab_receive(first.batch.clone(), true, &[]);
    b.collab_receive(first.batch, false, &[]);
    // One goes on behind the "1" as the other puts a letter right there.
    a.apply_edit(3, 3, "2", 1, 0.0, None);
    b.apply_edit(3, 3, "z", 1, 0.0, None);
    let second = a.collab_sendable().unwrap().batch;
    b.collab_receive(second, false, &[]);
    assert_eq!(b.text_content(0, b.len()), "x12z");
}

fn turn(other: impl Strategy<Value = Do>) -> impl Strategy<Value = (usize, Do)> {
    let what = prop_oneof![
        8 => prop::sample::select(vec!['0', '1', '2', '3']).prop_map(Key),
        4 => other,
        3 => Just(Pull),
        6 => Just(Push),
    ];
    (0usize..4, what)
}

fn turns(other: impl Strategy<Value = Do>) -> impl Strategy<Value = Vec<(usize, Do)>> {
    prop::collection::vec(turn(other), 1..60)
}

fn clients() -> impl Strategy<Value = Vec<Client>> {
    let client = prop::sample::select(vec![Client::New, Client::New, Client::Suggesting, Client::Old]);
    prop::collection::vec(client, 2..=4)
}

/// Everybody's letters are their own, so that nobody's word can be found in
/// another's.
fn own_letters((i, what): (usize, Do)) -> (usize, Do) {
    let own = |c: char| match c {
        '\n' => c,
        _ => char::from(b"0aAk"[i] + c as u8 - b'0'),
    };
    (i, if let Key(c) = what { Key(own(c)) } else { what })
}

/// [`play`] with whose turn it is and what they do in one list.
fn play_turns(clients: &[Client], turns: &[(usize, Do)]) -> (Vec<Person>, Vec<usize>) {
    let n = clients.len();
    let turns: Vec<_> = turns.iter().map(|&(i, what)| own_letters((i % n, what))).collect();
    let order: Vec<usize> = turns.iter().map(|t| t.0).collect();
    let does = |i| turns.iter().filter(|t| t.0 == i).map(|t| t.1).collect();
    let scripts: Vec<Vec<Do>> = (0..n).map(does).collect();
    let clients: Vec<_> = clients.iter().zip(&scripts).map(|(&c, s)| (c, &s[..])).collect();
    (play(&clients, &order), order)
}

proptest! {
    #![proptest_config(ProptestConfig::default())]

    #[test]
    fn whatever_is_typed_at_one_place_stays_whole(
        turns in turns(prop::sample::select(vec![Backspace, Backspace, Key('\n')])),
        clients in clients(),
    ) {
        let (people, order) = play_turns(&clients, &turns);
        assert_whole(&people, &order);
    }

    #[test]
    fn whatever_is_undone_and_redone_at_one_place_stays_whole(
        turns in turns(prop::sample::select(vec![Undo, Undo, Redo])),
        clients in clients(),
    ) {
        let (people, order) = play_turns(&clients, &turns);
        assert_whole(&people, &order);
    }

    /// With letters deleted, brought back by undo and deleted again on all
    /// sides of one place, a word can still be split, but by everybody alike.
    #[test]
    fn whatever_is_done_at_one_place_comes_to_one_document(
        turns in turns(prop::sample::select(vec![Backspace, Key('\n'), Undo, Undo, Redo])),
        clients in clients(),
    ) {
        play_turns(&clients, &turns);
    }
}
