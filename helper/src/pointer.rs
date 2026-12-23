//! Where a pointer input may land. Nothing here sends anything.

use std::collections::HashSet;

use hush_core::{Actions, Rect, Role, WindowInfo};

use crate::registry::visible_for_pointer;
use crate::{Nodes, Res, err};

/// An element this thin, in points, is not really showing.
const SLIVER: f64 = 1.0;

/// The centre of the part of the element that shows: its frame cut to the window and to every
/// scroll area around it. A long document's own centre is usually far outside the window.
pub fn visible_center(nodes: &Nodes, i: usize, win: &WindowInfo) -> Res<(f64, f64)> {
    let f = nodes[i]
        .frame
        .ok_or_else(|| err("unsupported", "element has no frame"))?;
    let (mut left, mut top) = (f.x.max(0.0), f.y.max(0.0));
    let mut right = (f.x + f.w).min(win.frame.w);
    let mut bottom = (f.y + f.h).min(win.frame.h);
    let mut parent = nodes[i].parent;
    while let Some(p) = parent {
        let clips = matches!(nodes[p].role, Role::ScrollArea | Role::WebArea);
        if let Some(clip) = nodes[p].frame.filter(|r| clips && !r.is_empty()) {
            left = left.max(clip.x);
            top = top.max(clip.y);
            right = right.min(clip.x + clip.w);
            bottom = bottom.min(clip.y + clip.h);
        }
        parent = nodes[p].parent;
    }
    if right <= left || bottom <= top {
        return Err(err(
            "not_visible",
            "no part of the element is in view; nothing was sent",
        ));
    }
    Ok(((left + right) / 2.0, (top + bottom) / 2.0))
}

/// Hit-test the pointer click before sending it. The point must be on a
/// visible, in-window part of the element, clipped by no scroll ancestor, and
/// no other press/select/link element that is not its ancestor or descendant
/// may contain the point.
pub fn pointer_checks(nodes: &Nodes, i: usize, win: &WindowInfo) -> Res<()> {
    let n = &nodes[i];
    if !visible_for_pointer(n) {
        return Err(err(
            "not_visible",
            "element is hidden, off screen or scrolled out; nothing was sent",
        ));
    }
    let f = n.frame.unwrap_or_default();
    // Chrome squashes an item below or beside the visible page to a sliver on its edge, where
    // something else is drawn.
    if f.w <= SLIVER || f.h <= SLIVER {
        return Err(err(
            "not_visible",
            "element is out of view at the edge of its page; nothing was sent",
        ));
    }
    let (x, y) = f.center();
    let w = Rect {
        x: 0.0,
        y: 0.0,
        w: win.frame.w,
        h: win.frame.h,
    };
    let inside = |r: &Rect| x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
    if !inside(&w) {
        return Err(err(
            "not_visible",
            "click point is outside the window; nothing was sent",
        ));
    }
    // The same accessibility object can be listed in two places (Chromium
    // lists a table's text under its cell and again under its row). Every
    // listing of the target counts as the target for the ancestor and
    // descendant tests.
    let same: Vec<usize> = (0..nodes.len())
        .filter(|&j| j == i || (n.handle.is_some() && nodes[j].handle == n.handle))
        .collect();
    let mut ancestors = HashSet::new();
    for &s in &same {
        let mut c = nodes[s].parent;
        while let Some(p) = c {
            ancestors.insert(p);
            if nodes[p].role == Role::ScrollArea || nodes[p].role == Role::WebArea {
                if let Some(pf) = nodes[p].frame {
                    if !pf.is_empty() && !inside(&pf) {
                        return Err(err(
                            "not_visible",
                            "click point is clipped by a scroll area; nothing was sent",
                        ));
                    }
                }
            }
            c = nodes[p].parent;
        }
    }
    let mut descendants = HashSet::new();
    for (j, m) in nodes.iter().enumerate() {
        let mut c = m.parent;
        while let Some(p) = c {
            if same.contains(&p) {
                descendants.insert(j);
                break;
            }
            c = nodes[p].parent;
        }
    }
    for (j, m) in nodes.iter().enumerate() {
        if same.contains(&j) || ancestors.contains(&j) || descendants.contains(&j) {
            continue;
        }
        let clickable = m.actions.has(Actions::PRESS)
            || m.actions.has(Actions::SELECT)
            || matches!(m.role, Role::Link | Role::Button | Role::Row);
        if clickable && visible_for_pointer(m) && m.frame.is_some_and(|r| inside(&r)) {
            // Same-row overlap with a row that contains the target is fine
            // (ancestors are skipped); a different clickable thing is not.
            return Err(err(
                "ambiguous_point",
                format!(
                    "another clickable {:?} {:?} also covers the click point; nothing was sent",
                    m.role.word(),
                    m.name
                ),
            ));
        }
    }
    Ok(())
}
