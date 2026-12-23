//! The long-running ID registry.
//!
//! One `WindowRegistry` per (process, window), kept for the life of the
//! helper. An ID belongs to one live accessibility object, compared with
//! `Eq + Hash` on the handle the platform gives (`Handle::Ax(Element)`,
//! which is `CFEqual` on the `AXUIElement`). Never by pointer, label,
//! identifier or position.
//!
//! Rules:
//! 1. Same object in a later read: same ID.
//! 2. Object absent from a read: its ID is *retired*. A retired ID is never
//!    handed out again, and acting on it fails; there is no search for a
//!    look-alike.
//! 3. A new object always gets a new ID, even when it looks identical to a
//!    retired one. (The graveyard only counts how often an object that was
//!    retired comes back; it does not restore IDs.)
//! 4. Each ID has a *planned* signature: what the caller was shown. Before an
//!    action the helper re-reads the window and compares the current
//!    signature (role, own name, enclosing row/sibling text) with the planned
//!    one. A recycled row that now says something else is rejected, so a
//!    queued action cannot be redirected to different content.
//! 5. Nodes without an accessibility handle (`Handle::Seen`, read from
//!    pixels) get no ID at all.

use std::collections::HashMap;
use std::hash::Hash;

use hush_core::{Node, Role, States};

/// What a caller has to see to know an ID still means the same thing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sig {
    pub role: Role,
    /// The element's own name (for static text, its text).
    pub name: String,
    /// Text of the enclosing row or cell, then of the siblings. Empty when
    /// there is none.
    pub ctx: String,
}

impl Sig {
    /// Short, stable text form, so a caller can hand it back as `expect_sig`.
    pub fn digest(&self) -> String {
        // FNV-1a 64 over role word, name and ctx.
        let mut h: u64 = 0xcbf29ce484222325;
        for part in [self.role.word(), "\u{1}", &self.name, "\u{1}", &self.ctx] {
            for b in part.bytes() {
                h ^= u64::from(b);
                h = h.wrapping_mul(0x100000001b3);
            }
        }
        format!("{h:016x}")
    }
}

#[derive(Debug)]
struct Entry<E> {
    handle: E,
    /// Signature as of the latest read the registry has seen.
    current: Sig,
    /// Signature as of the latest read delivered to the caller; `None` for an
    /// object the caller has never been shown.
    planned: Option<Sig>,
    born: u64,
    last_seen: u64,
}

#[derive(Clone, Debug)]
pub struct Retired {
    pub planned: Option<Sig>,
    pub at_epoch: u64,
}

#[derive(Debug, Default, Clone)]
pub struct Counts {
    pub nodes: usize,
    pub with_id: usize,
    pub without_id: usize,
    pub kept: usize,
    pub new: usize,
    pub retired: usize,
    /// Objects that were retired earlier and are back (they get a new ID).
    pub reappeared: usize,
    /// Extra listings of an object already listed in the same read (Chromium
    /// lists a table's text under its cell and again under its row). They
    /// share the object's ID.
    pub duplicate_listings: usize,
    /// Kept objects whose signature differs from the one the caller was shown.
    pub sig_changed: usize,
}

#[derive(Debug)]
pub struct Observation {
    /// ID per input node; `None` for nodes with no accessibility handle.
    pub ids: Vec<Option<u64>>,
    /// True for a repeat listing of an object already listed earlier in the same read.
    pub dups: Vec<bool>,
    pub sigs: Vec<Sig>,
    pub retired_ids: Vec<u64>,
    pub counts: Counts,
    pub epoch: u64,
}

#[derive(Debug)]
pub enum Verdict {
    /// Same object, same signature. Safe to act (subject to the action's own checks).
    Valid { index: usize, current: Sig },
    /// The ID was never issued in this window's registry.
    Unknown,
    /// The object is gone from the window.
    Retired {
        planned: Option<Sig>,
        since_epoch: u64,
    },
    /// Same object, but what it stands for changed since the caller saw it.
    Changed { planned: Sig, current: Sig },
    /// Live object, but the caller was never shown it.
    NeverShown,
}

#[derive(Debug)]
pub struct WindowRegistry<E> {
    next: u64,
    epoch: u64,
    live: HashMap<E, u64>,
    entries: HashMap<u64, Entry<E>>,
    retired: HashMap<u64, Retired>,
    /// Retired objects, kept only to count reappearances.
    graveyard: HashMap<E, u64>,
}

const GRAVEYARD_CAP: usize = 20_000;

impl<E> Default for WindowRegistry<E> {
    fn default() -> Self {
        WindowRegistry {
            next: 1,
            epoch: 0,
            live: HashMap::new(),
            entries: HashMap::new(),
            retired: HashMap::new(),
            graveyard: HashMap::new(),
        }
    }
}

impl<E: Clone + Eq + Hash> WindowRegistry<E> {
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    pub fn live_len(&self) -> usize {
        self.live.len()
    }

    pub fn retired_len(&self) -> usize {
        self.retired.len()
    }

    /// Record one read. IDs are assigned to handles, missing handles retire.
    /// `deliver` says the caller is shown this read (so its signatures become
    /// the planned ones). A validation read before an action passes `false`.
    pub fn observe(&mut self, nodes: &[Node<Option<E>>], deliver: bool) -> Observation {
        self.epoch += 1;
        let epoch = self.epoch;
        let sigs = signatures(nodes);
        let mut counts = Counts {
            nodes: nodes.len(),
            ..Counts::default()
        };
        let mut ids = Vec::with_capacity(nodes.len());
        let mut dups = vec![false; nodes.len()];
        let mut seen_now: Vec<u64> = Vec::new();
        for (index, node) in nodes.iter().enumerate() {
            let Some(handle) = &node.handle else {
                counts.without_id += 1;
                ids.push(None);
                continue;
            };
            counts.with_id += 1;
            if let Some(&id) = self.live.get(handle) {
                if let Some(entry) = self.entries.get_mut(&id) {
                    if entry.last_seen == epoch {
                        // Same object listed again in this read: same ID,
                        // flagged, and the first listing's signature stays.
                        counts.duplicate_listings += 1;
                        dups[index] = true;
                        ids.push(Some(id));
                        continue;
                    }
                    if entry.planned.as_ref().is_some_and(|p| *p != sigs[index]) {
                        counts.sig_changed += 1;
                    }
                    entry.current = sigs[index].clone();
                    entry.last_seen = epoch;
                }
                counts.kept += 1;
                seen_now.push(id);
                ids.push(Some(id));
            } else {
                if self.graveyard.remove(handle).is_some() {
                    counts.reappeared += 1;
                }
                let id = self.next;
                self.next += 1;
                self.live.insert(handle.clone(), id);
                self.entries.insert(
                    id,
                    Entry {
                        handle: handle.clone(),
                        current: sigs[index].clone(),
                        planned: None,
                        born: epoch,
                        last_seen: epoch,
                    },
                );
                counts.new += 1;
                seen_now.push(id);
                ids.push(Some(id));
            }
        }
        // Retire whatever this read did not contain.
        let gone: Vec<u64> = self
            .entries
            .iter()
            .filter(|(_, e)| e.last_seen != epoch)
            .map(|(id, _)| *id)
            .collect();
        let mut retired_ids = Vec::with_capacity(gone.len());
        for id in gone {
            if let Some(entry) = self.entries.remove(&id) {
                self.live.remove(&entry.handle);
                if self.graveyard.len() >= GRAVEYARD_CAP {
                    self.graveyard.clear();
                }
                self.graveyard.insert(entry.handle, id);
                self.retired.insert(
                    id,
                    Retired {
                        planned: entry.planned,
                        at_epoch: epoch,
                    },
                );
                retired_ids.push(id);
            }
        }
        retired_ids.sort_unstable();
        counts.retired = retired_ids.len();
        if deliver {
            for id in &seen_now {
                if let Some(entry) = self.entries.get_mut(id) {
                    entry.planned = Some(entry.current.clone());
                }
            }
        }
        Observation {
            ids,
            dups,
            sigs,
            retired_ids,
            counts,
            epoch,
        }
    }

    /// Whether `id` may still be acted on, judged against the read just
    /// recorded by `observe(.., false)`. `expect` overrides the planned
    /// signature (a caller that queued the action from an older read passes
    /// the signature it saw then).
    pub fn validate(
        &self,
        id: u64,
        nodes: &[Node<Option<E>>],
        observation: &Observation,
        expect: Option<&Sig>,
    ) -> Verdict {
        let Some(entry) = self.entries.get(&id) else {
            return match self.retired.get(&id) {
                Some(r) => Verdict::Retired {
                    planned: r.planned.clone(),
                    since_epoch: r.at_epoch,
                },
                None => Verdict::Unknown,
            };
        };
        let Some(index) = observation.ids.iter().position(|x| *x == Some(id)) else {
            // Live in the registry but absent from this read cannot happen
            // after `observe`; be strict anyway.
            return Verdict::Retired {
                planned: entry.planned.clone(),
                since_epoch: self.epoch,
            };
        };
        let _ = nodes;
        let planned = match (expect, &entry.planned) {
            (Some(e), _) => e.clone(),
            (None, Some(p)) => p.clone(),
            (None, None) => return Verdict::NeverShown,
        };
        let current = observation.sigs[index].clone();
        if planned == current {
            Verdict::Valid { index, current }
        } else {
            Verdict::Changed { planned, current }
        }
    }

    pub fn born(&self, id: u64) -> Option<u64> {
        self.entries.get(&id).map(|e| e.born)
    }
}

// ---------------------------------------------------------------------------
// Signatures

const CTX_MAX: usize = 160;

/// Whitespace-flattened and length-bounded text, the form every signature
/// field takes. Public so `expect.name` from a caller is compared in the same
/// form as the helper's own names (a raw name with a newline or more than
/// `CTX_MAX` characters would otherwise never match its own signature).
pub fn clip(text: &str) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    flat.chars().take(CTX_MAX).collect()
}

fn is_row_like(role: Role) -> bool {
    matches!(role, Role::Row | Role::Cell)
}

/// Joined text of descendants of `root` that are static text (or carry a
/// name and no children), in order, bounded.
fn text_under(nodes: &[Node<Option<impl Sized>>], children: &[Vec<usize>], root: usize) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let mut stack = vec![root];
    let mut budget = 40usize;
    while let Some(i) = stack.pop() {
        if budget == 0 {
            break;
        }
        budget -= 1;
        let n = &nodes[i];
        if n.role == Role::Text && !n.name.is_empty() {
            parts.push(&n.name);
        } else if let Some(v) = n.value.as_deref().filter(|_| n.role == Role::Text) {
            parts.push(v);
        }
        for &c in children[i].iter().rev() {
            stack.push(c);
        }
    }
    clip(&parts.join(" | "))
}

pub fn signatures<E>(nodes: &[Node<Option<E>>]) -> Vec<Sig> {
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); nodes.len()];
    for (i, n) in nodes.iter().enumerate() {
        if let Some(p) = n.parent {
            children[p].push(i);
        }
    }
    let mut row_text: HashMap<usize, String> = HashMap::new();
    let mut sib_text: HashMap<usize, String> = HashMap::new();
    let mut sigs = Vec::with_capacity(nodes.len());
    for (i, n) in nodes.iter().enumerate() {
        // Nearest Row at or above this node; failing that, the nearest Cell
        // above it.
        let mut row = None;
        let mut cell = None;
        let mut cur = Some(i);
        let mut hops = 0;
        while let Some(c) = cur {
            if nodes[c].role == Role::Row {
                row = Some(c);
                break;
            }
            if c != i && is_row_like(nodes[c].role) && cell.is_none() {
                cell = Some(c);
            }
            cur = nodes[c].parent;
            hops += 1;
            if hops > 64 {
                break;
            }
        }
        let row = row.or(cell);
        let row_part = match row {
            Some(r) => row_text
                .entry(r)
                .or_insert_with(|| text_under(nodes, &children, r))
                .clone(),
            None => String::new(),
        };
        // Sibling text: names of Text children of the parent, other than self.
        let sib_part = match n.parent {
            Some(p) => sib_text
                .entry(p)
                .or_insert_with(|| {
                    let mut parts: Vec<&str> = Vec::new();
                    parts.push(nodes[p].name.as_str());
                    for &c in children[p].iter().take(12) {
                        if nodes[c].role == Role::Text && !nodes[c].name.is_empty() {
                            parts.push(&nodes[c].name);
                        }
                    }
                    clip(&parts.join(" | "))
                })
                .clone(),
            None => String::new(),
        };
        // A node's own text must not make its own context change when only
        // its own name does: keep the context free of the node itself where
        // it is plain text.
        let ctx = if n.role == Role::Text {
            row_part
        } else {
            format!("{row_part}§{sib_part}")
        };
        sigs.push(Sig {
            role: n.role,
            name: clip(&n.name),
            ctx,
        });
    }
    sigs
}

/// Whether the element is something a pointer can land on right now:
/// has a frame, is not hidden/offscreen/scrolled out.
pub fn visible_for_pointer<E>(node: &Node<Option<E>>) -> bool {
    node.frame.is_some_and(|f| !f.is_empty())
        && !node.states.has(States::OFFSCREEN)
        && !node.states.has(States::HIDDEN)
        && !node.states.has(States::SCROLLED)
}
