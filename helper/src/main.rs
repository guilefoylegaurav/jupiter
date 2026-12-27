//! `jupiter-helper`: a long-running process that speaks JSON lines on stdin and
//! stdout and drives `hush_macos::MacPlatform` through `hush_core::Platform`.
//!
//! It reads windows *before* Hush folds them into an outline (`View::build`)
//! and assigns refs (`RefTable`), and keeps its own registry of IDs keyed on
//! the real accessibility object (`Handle::Ax`). See `registry.rs` for the
//! ID rules.
//!
//! Started from Sleight's `hush-helper`; Hush v0.9.2 is pinned by revision.
//! Build: `npm run build:helper`. The process running it needs macOS Accessibility permission.
//!
//! # Protocol
//!
//! One JSON object per line in, one reply line out, in order.
//!
//! - `{"cmd":"ping"}` → `{"ok":true,"session":S}`. IDs from another session are refused.
//! - `{"cmd":"apps","query":"Calc"?}` → running apps with `pid`.
//! - `{"cmd":"windows","pid":N}` → window ids, titles, frames, `main`.
//! - `{"cmd":"read","pid":N,"window":W?}` → `nodes[]` (`id` like `"e12"` or null
//!   for pixel-read text, `role` word, `name`, `value`, `frame`, `states`,
//!   `actions`, `parent` index, `new`, `dup`, `sig`, `ctx`), `retired[]`, `stats`.
//!   A read is *delivered*: its signatures become each ID's planned signature.
//!   The `read` command requests app-wide accessibility for every app family;
//!   `act` validation never enables flags or polls for accessibility readiness.
//!   `accessibility` reports flag write/readback results, not content completeness.
//! - `{"cmd":"act","pid":N,"window":W,"session":S,"id":"e12"?,"op":..,
//!   "expect":{"role","name","ctx"}?,"nonce":..,"guard_title":..?,"observe":bool,
//!   "settle":bool?}` → `{"ok":true,"performed",..,"after"?,"after_error"?}` or
//!   `{"ok":false,"sent":false,"error":{"kind":"rejected","reason":
//!   "retired|changed|unknown|never_shown|duplicate"}}`.
//!   Ops: `press`, `select`, `focus`, `take_focus`, `show_menu`, `show`,
//!   `set_value`, `type`, `key`, `click`, `click_point`, `right_click`,
//!   `scroll` (`dx`,`dy` lines over the visible part of the element, `repeat` times); `menu`
//!   (`path`); `lane`, `unlane`, `hand_over`; `select_text` and `paste` (`text`);
//!   `hover` (`id`, or `x`,`y`; may return `help`); and at window points, which need
//!   `expect_size:[w,h]` and the `picture` they were chosen from: `click_at` (`x`,`y`,`button`?,`count`?), `scroll_at`
//!   (`x`,`y`,`dx`,`dy`, `repeat` times), `drag` (`from`,`to`), `timeline` (`events`, Hush's
//!   "MS VERB ARGS" lines).
//! - `{"cmd":"pages","pid":N,"window":W}` → `window_found`, `complete`, `title` and
//!   `pages[]` (`frame` relative to the window, `loaded`, `busy`, `progress`, each null
//!   when not reported): the window's web areas, for telling whether a page is still
//!   loading. See `pages.rs`.
//! - `{"cmd":"menus","pid":N}` → every menu bar item: `path`, `shortcut`, `enabled`.
//! - `{"cmd":"press_menu","pid":N,"path":[..],"nonce":..}`: for an app with no window.
//! - `{"cmd":"see","pid":N,"window":W,"region":[x,y,w,h]?,"max_width":N?}` →
//!   base64 `jpeg`, its `picture` number and `region`. Needs Screen Recording permission.
//!   Only the newest picture of a window can be used for an input at a point.
//! - `{"cmd":"open","name":..,"id":..,"args":[..]?,"env":{..}?,"new_instance":bool?,"nonce":..}`.
//! - `{"cmd":"script","source":..,"language":"applescript|javascript","nonce":..}`.
//! - `record_start` (`pid`,`window`) → `recording`; `record_stop` (`recording`,
//!   `out`, `marks`?, `captions`?, `label`?); `record_cancel` (`recording`).
//! - `registry`, `forget`, `quit`: diagnostics and shutdown.
//!
//! # Rules for `act`
//!
//! - Before performing, the helper reads the window again (without delivering
//!   it), retires missing objects and compares the target's signature.
//! - A caller that planned from an older read must pass `expect` with the
//!   **full** `{role, name, ctx}` from that read. A malformed `expect` (for
//!   example the `sig` digest) is a `bad_request`, never a silent fallback to
//!   the newest read.
//! - Every refusal before performing carries `sent:false`. One perform per
//!   request; a `nonce` is accepted once and never replayed.
//! - Validation cannot catch a change that the accessibility tree has not yet
//!   reported (a lag of under 20 ms was measured in Chrome).

mod accessibility;
mod pages;
mod picture;
mod pointer;
mod registry;
mod tools;

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use hush_core::platform::HoverDelivery;
use hush_core::{
    Actions, AppInfo, Button, Error, KeyCombo, Node, Op, Pace, Platform, Poll, Rect, Role, Settle,
    States, WindowInfo,
};
use hush_macos::{Element, Handle, MacPlatform};
use serde_json::{Value, json};

use picture::Picture;
use pointer::{pointer_checks, visible_center};
use registry::{Observation, Sig, Verdict, WindowRegistry, clip};

type Nodes = Vec<Node<Option<Element>>>;

static TERMINATED: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    TERMINATED.store(true, Ordering::SeqCst);
}

/// Pause between the wheel events of one scroll: Chrome merges events that arrive together and
/// then moves a single page.
const SCROLL_GAP: Duration = Duration::from_millis(120);

struct Helper {
    platform: MacPlatform,
    accessibility: accessibility::Accessibility,
    session: String,
    apps: HashMap<u32, AppInfo>,
    windows: HashMap<(u32, u64), WindowInfo>,
    regs: HashMap<(u32, u64), WindowRegistry<Element>>,
    paces: HashMap<u32, Pace>,
    /// Nonces of actions already sent: a repeat is refused, never replayed.
    sent: HashSet<String>,
    sent_order: VecDeque<String>,
    /// The newest picture given out for each window.
    pictures: HashMap<(u32, u64), Picture>,
    next_picture: u64,
    /// Recordings started and not yet stopped.
    recordings: HashSet<u64>,
}

type Res<T> = Result<T, Value>;

fn err(kind: &str, message: impl Into<String>) -> Value {
    json!({"ok": false, "error": {"kind": kind, "message": message.into()}})
}

fn hush_err(e: Error) -> Value {
    let (kind, m) = match &e {
        Error::NotFound(m) => ("not_found", m.clone()),
        Error::Permission(m) => ("permission", m.clone()),
        Error::Unsupported(m) => ("unsupported", m.clone()),
        Error::Stale(m) => ("stale", m.clone()),
        Error::Failed(m) => ("failed", m.clone()),
    };
    err(kind, m)
}

fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 10_000.0).round() / 10.0
}

fn state_names(s: States) -> Vec<&'static str> {
    [
        (States::DISABLED, "disabled"),
        (States::FOCUSED, "focused"),
        (States::SELECTED, "selected"),
        (States::CHECKED, "checked"),
        (States::MIXED, "mixed"),
        (States::EXPANDED, "expanded"),
        (States::HIDDEN, "hidden"),
        (States::EDITABLE, "editable"),
        (States::BUSY, "busy"),
        (States::OFFSCREEN, "offscreen"),
        (States::SCROLLED, "scrolled"),
        (States::COLLAPSED, "collapsed"),
    ]
    .into_iter()
    .filter(|(f, _)| s.has(*f))
    .map(|(_, n)| n)
    .collect()
}

fn action_names(a: Actions) -> Vec<&'static str> {
    [
        (Actions::PRESS, "press"),
        (Actions::INCREMENT, "increment"),
        (Actions::DECREMENT, "decrement"),
        (Actions::SHOW_MENU, "show_menu"),
        (Actions::CONFIRM, "confirm"),
        (Actions::CANCEL, "cancel"),
        (Actions::PICK, "pick"),
        (Actions::SCROLL_TO_VISIBLE, "scroll_to_visible"),
        (Actions::SET_VALUE, "set_value"),
        (Actions::FOCUS, "focus"),
        (Actions::SELECT, "select"),
    ]
    .into_iter()
    .filter(|(f, _)| a.has(*f))
    .map(|(_, n)| n)
    .collect()
}

fn frame_json(f: Option<Rect>) -> Value {
    match f {
        Some(f) => json!([round1(f.x), round1(f.y), round1(f.w), round1(f.h)]),
        None => Value::Null,
    }
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn sig_json(s: &Sig) -> Value {
    json!({"role": s.role.word(), "name": s.name, "ctx": s.ctx, "digest": s.digest()})
}

fn parse_id(v: &Value) -> Res<u64> {
    v.as_str()
        .and_then(|s| s.strip_prefix('e'))
        .and_then(|n| n.parse().ok())
        .ok_or_else(|| err("bad_request", "id must look like \"e12\""))
}

fn click_count(req: &Value) -> u8 {
    req.get("count")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .clamp(1, 2) as u8
}

/// Scroll lines right and down.
fn scroll_lines(req: &Value) -> (i32, i32) {
    let lines = |key: &str| req.get(key).and_then(Value::as_i64).unwrap_or(0) as i32;
    (lines("dx"), lines("dy"))
}

/// The wheel events after the first one, for `repeat`. Chrome moves at most one page per wheel
/// event, so a longer way takes several.
fn more_scrolls<'a>(req: &Value, x: f64, y: f64) -> Vec<Op<'a, Handle>> {
    let (dx, dy) = scroll_lines(req);
    let times = req.get("repeat").and_then(Value::as_u64).unwrap_or(1);
    (1..times.clamp(1, 20))
        .map(|_| Op::Scroll { x, y, dx, dy })
        .collect()
}

fn u(req: &Value, key: &str) -> Res<u64> {
    req.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| err("bad_request", format!("missing integer \"{key}\"")))
}

impl Helper {
    fn new() -> Res<Helper> {
        let platform = MacPlatform::new().map_err(hush_err)?;
        let session = format!(
            "h{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis() as u64)
                ^ (u64::from(std::process::id()) << 40)
        );
        Ok(Helper {
            platform,
            accessibility: accessibility::Accessibility::default(),
            session,
            apps: HashMap::new(),
            windows: HashMap::new(),
            regs: HashMap::new(),
            paces: HashMap::new(),
            sent: HashSet::new(),
            sent_order: VecDeque::new(),
            pictures: HashMap::new(),
            next_picture: 1,
            recordings: HashSet::new(),
        })
    }

    fn app(&mut self, pid: u32) -> Res<AppInfo> {
        if let Some(a) = self.apps.get(&pid) {
            return Ok(a.clone());
        }
        let found = self.platform.apps(None).map_err(hush_err)?;
        self.apps = found
            .into_iter()
            .filter_map(|a| a.pid.map(|p| (p, a)))
            .collect();
        // A process that vanished takes its IDs with it.
        let alive: HashSet<u32> = self.apps.keys().copied().collect();
        self.accessibility.retain(&alive);
        self.regs.retain(|(p, _), _| alive.contains(p));
        self.windows.retain(|(p, _), _| alive.contains(p));
        self.pictures.retain(|(p, _), _| alive.contains(p));
        self.apps
            .get(&pid)
            .cloned()
            .ok_or_else(|| err("not_found", format!("no running process {pid}")))
    }

    fn list_windows(&mut self, pid: u32) -> Res<Vec<WindowInfo>> {
        let app = self.app(pid)?;
        let list = self.platform.windows(&app).map_err(hush_err)?;
        let ids: HashSet<u64> = list.iter().map(|w| w.id).collect();
        self.windows
            .retain(|(p, w), _| *p != pid || ids.contains(w));
        // A window that closed takes its IDs with it.
        self.regs.retain(|(p, w), _| *p != pid || ids.contains(w));
        self.pictures
            .retain(|(p, w), _| *p != pid || ids.contains(w));
        for w in &list {
            self.windows.insert((pid, w.id), w.clone());
        }
        Ok(list)
    }

    fn window(&mut self, pid: u32, req: &Value) -> Res<WindowInfo> {
        if let Some(id) = req.get("window").and_then(Value::as_u64) {
            if let Some(w) = self.windows.get(&(pid, id)) {
                return Ok(w.clone());
            }
            let list = self.list_windows(pid)?;
            return list
                .into_iter()
                .find(|w| w.id == id)
                .ok_or_else(|| err("not_found", format!("window {id} not found")));
        }
        let list = self.list_windows(pid)?;
        list.iter()
            .find(|w| w.main && !w.minimized)
            .or_else(|| list.first())
            .cloned()
            .ok_or_else(|| err("not_found", "the app has no windows"))
    }

    /// Activation and settling belong to explicit content reads, never pre-dispatch
    /// validation. Poll only AX, then let the final full read add pixel text once.
    fn content_read(
        &mut self,
        pid: u32,
        win: &WindowInfo,
    ) -> Res<(Nodes, Vec<String>, WindowInfo)> {
        let app = self.app(pid)?;
        let requested = self.accessibility.request(pid).map_err(hush_err)?;
        if requested || !self.regs.contains_key(&(pid, win.id)) {
            let deadline = Instant::now() + accessibility::CONTENT_WAIT;
            loop {
                match self.platform.read_native(&app, win) {
                    Ok(snap) => {
                        if !self.accessibility.needs_content(pid, &snap.nodes)
                            || Instant::now() >= deadline
                        {
                            break;
                        }
                        std::thread::sleep(accessibility::CONTENT_POLL);
                    }
                    Err(Error::Permission(message)) => {
                        return Err(hush_err(Error::Permission(message)));
                    }
                    // The full read below remains authoritative and retains its stale-window
                    // retry and pixel fallback. An optional native poll must not discard it.
                    Err(_) => break,
                }
            }
        }
        self.raw_read(pid, win)
    }

    /// One platform read, converted: `Handle::Ax` becomes an `Element`,
    /// `Handle::Seen` (pixels) becomes `None` and never gets an ID.
    fn raw_read(&mut self, pid: u32, win: &WindowInfo) -> Res<(Nodes, Vec<String>, WindowInfo)> {
        let mut snap = self.platform_read(pid, win)?;
        let nodes: Nodes = std::mem::take(&mut snap.nodes)
            .into_iter()
            .map(|n| Node {
                handle: match n.handle {
                    Handle::Ax(e) => Some(e),
                    Handle::Seen(_) => None,
                },
                role: n.role,
                name: n.name,
                value: n.value,
                frame: n.frame,
                states: n.states,
                actions: n.actions,
                parent: n.parent,
                unread: n.unread,
            })
            .collect();
        Ok((nodes, snap.menus, snap.window))
    }

    fn platform_read(&mut self, pid: u32, win: &WindowInfo) -> Res<hush_core::Snapshot<Handle>> {
        let app = self.app(pid)?;
        match self.platform.read(&app, win) {
            Ok(s) => Ok(s),
            Err(Error::Stale(_) | Error::NotFound(_)) => {
                // The window list may be old; refresh once and try again.
                let list = self.list_windows(pid)?;
                let w = list
                    .into_iter()
                    .find(|w| w.id == win.id)
                    .ok_or_else(|| err("stale", format!("window {} is gone", win.id)))?;
                self.platform.read(&app, &w).map_err(hush_err)
            }
            Err(e) => Err(hush_err(e)),
        }
    }

    fn read_cmd(&mut self, req: &Value) -> Res<Value> {
        let pid = u(req, "pid")? as u32;
        let win = self.window(pid, req)?;
        let deliver = req.get("deliver").and_then(Value::as_bool).unwrap_or(true);
        let compact = req.get("compact").and_then(Value::as_bool).unwrap_or(false);
        let t0 = Instant::now();
        let (nodes, menus, info) = self.content_read(pid, &win)?;
        let read_ms = ms(t0);
        let t1 = Instant::now();
        let reg = self.regs.entry((pid, win.id)).or_default();
        let before_live = reg.live_len();
        let obs = reg.observe(&nodes, deliver);
        let reconcile_ms = ms(t1);
        let epoch = obs.epoch;
        let born: Vec<bool> = obs
            .ids
            .iter()
            .map(|id| id.and_then(|i| reg.born(i)).is_some_and(|b| b == epoch))
            .collect();
        let rendered: Vec<Value> = nodes
            .iter()
            .enumerate()
            .map(|(i, n)| node_json(i, n, &obs, born[i], compact))
            .collect();
        Ok(json!({
            "ok": true,
            "session": self.session,
            "pid": pid,
            "window": win.id,
            "title": info.title,
            "frame": [info.frame.x, info.frame.y, info.frame.w, info.frame.h],
            "epoch": epoch,
            "menus": menus,
            "accessibility": self.accessibility.report(pid),
            "nodes": rendered,
            "retired": obs.retired_ids.iter().map(|i| format!("e{i}")).collect::<Vec<_>>(),
            "stats": {
                "nodes": obs.counts.nodes,
                "with_id": obs.counts.with_id,
                "without_id": obs.counts.without_id,
                "kept": obs.counts.kept,
                "new": obs.counts.new,
                "retired": obs.counts.retired,
                "reappeared": obs.counts.reappeared,
                "duplicate_listings": obs.counts.duplicate_listings,
                "sig_changed": obs.counts.sig_changed,
                "live_before": before_live,
                "read_ms": read_ms,
                "reconcile_ms": reconcile_ms,
            }
        }))
    }

    /// Performs one operation, then the rest of its composite step (focus,
    /// then Space). Each is sent once; a failure stops the rest.
    fn perform_all<'a>(
        &self,
        app: &AppInfo,
        win: &WindowInfo,
        op: Op<'a, Handle>,
        then: Vec<Op<'a, Handle>>,
    ) -> hush_core::Result<()> {
        self.platform.perform(app, win, op)?;
        for next in then {
            if matches!(next, Op::Scroll { .. }) {
                std::thread::sleep(SCROLL_GAP);
            }
            self.platform.perform(app, win, next)?;
        }
        Ok(())
    }

    /// A right-click by element: its own menu action, or a pointer click at `at` when the
    /// element has no such action. macOS refuses a missing action before doing anything, so
    /// the pointer click is never a second attempt at something already sent.
    fn right_click(
        &self,
        app: &AppInfo,
        win: &WindowInfo,
        op: Op<'_, Handle>,
        at: Option<(f64, f64)>,
    ) -> (hush_core::Result<()>, &'static str) {
        match (self.platform.perform(app, win, op), at) {
            (Err(Error::Unsupported(_)), Some((x, y))) => {
                let click = Op::Click {
                    x,
                    y,
                    button: Button::Right,
                    count: 1,
                };
                (self.platform.perform(app, win, click), "pointer_click")
            }
            (result, _) => (result, "show_menu"),
        }
    }

    fn build_op<'a>(
        &self,
        req: &'a Value,
        op: &str,
        handle: Option<&'a Handle>,
        node: Option<&Node<Option<Element>>>,
        path: &'a [String],
        at: Option<(f64, f64)>,
    ) -> Res<(Op<'a, Handle>, &'static str, Vec<Op<'a, Handle>>)> {
        let need = |what: &str| {
            handle.ok_or_else(|| err("bad_request", format!("{what} needs an element id")))
        };
        let text = || {
            req.get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| err("bad_request", "missing \"text\""))
        };
        Ok(match op {
            "press" => (Op::Press(need("press")?), "press", vec![]),
            "menu" => (Op::Menu(path), "menu", vec![]),
            "lane" => (Op::Lane, "lane", vec![]),
            "unlane" => (Op::Unlane, "unlane", vec![]),
            "hand_over" => (Op::HandOver, "hand_over", vec![]),
            "click_at" => {
                let (x, y) = tools::point(req)?;
                let button = tools::button(req)?;
                let count = click_count(req);
                (
                    Op::Click {
                        x,
                        y,
                        button,
                        count,
                    },
                    "pointer_click",
                    vec![],
                )
            }
            "scroll_at" => {
                let (x, y) = tools::point(req)?;
                let (dx, dy) = scroll_lines(req);
                (
                    Op::Scroll { x, y, dx, dy },
                    "scroll",
                    more_scrolls(req, x, y),
                )
            }
            "select" => (Op::Select(need("select")?), "select", vec![]),
            "focus" => (Op::Focus(need("focus")?), "focus", vec![]),
            "take_focus" => (Op::TakeFocus(need("take_focus")?), "take_focus", vec![]),
            "show_menu" => (Op::ShowMenu(need("show_menu")?), "show_menu", vec![]),
            "show" => (
                Op::ScrollIntoView(need("show")?),
                "scroll_into_view",
                vec![],
            ),
            "set_value" => (
                Op::SetValue(need("set_value")?, text()?),
                "set_value",
                vec![],
            ),
            "select_text" => (
                Op::SelectText(need("select_text")?, text()?),
                "select_text",
                vec![],
            ),
            "paste" => (Op::Paste(need("paste")?, text()?), "paste", vec![]),
            "type" => (
                Op::Type {
                    text: text()?,
                    into: handle,
                },
                "type",
                vec![],
            ),
            "key" => {
                let combo = req
                    .get("combo")
                    .and_then(Value::as_str)
                    .ok_or_else(|| err("bad_request", "missing \"combo\""))?;
                let combo = KeyCombo::parse(combo).map_err(|m| err("bad_request", m))?;
                let repeat = req.get("repeat").and_then(Value::as_u64).unwrap_or(1) as u16;
                (Op::Key { combo, repeat }, "key", vec![])
            }
            // Hush's own routing for a single left click by element, minus
            // its pointer fallback: Press, else Focus (text input), else
            // Select (row). Nothing is sent a second time.
            "click" => {
                let h = need("click")?;
                let n = node.ok_or_else(|| err("internal", "no node"))?;
                if n.actions.has(Actions::PRESS)
                    && n.states.has(States::SCROLLED)
                    && n.role == Role::Button
                {
                    // Chromium ignores a press on a button scrolled out of
                    // the page: focus it (which scrolls it in), then Space.
                    let space = KeyCombo::parse("space").map_err(|m| err("internal", m))?;
                    (
                        Op::TakeFocus(h),
                        "focus+space",
                        vec![Op::Key {
                            combo: space,
                            repeat: 1,
                        }],
                    )
                } else if n.actions.has(Actions::PRESS) {
                    (Op::Press(h), "press", vec![])
                } else if n.role.is_text_input() {
                    (Op::Focus(h), "focus", vec![])
                } else if n.actions.has(Actions::SELECT) || n.role == Role::Row {
                    (Op::Select(h), "select", vec![])
                } else {
                    return Err(err(
                        "unsupported",
                        "this element has no press/focus/select; use click_point if it is visible",
                    ));
                }
            }
            "click_point" => {
                let n =
                    node.ok_or_else(|| err("bad_request", "click_point needs an element id"))?;
                let f = n
                    .frame
                    .ok_or_else(|| err("unsupported", "element has no frame"))?;
                let (x, y) = f.center();
                let count = click_count(req);
                let button = tools::button(req)?;
                (
                    Op::Click {
                        x,
                        y,
                        button,
                        count,
                    },
                    "pointer_click",
                    vec![],
                )
            }
            "scroll" => {
                let (x, y) = at.ok_or_else(|| err("bad_request", "scroll needs an element id"))?;
                let (dx, dy) = scroll_lines(req);
                (
                    Op::Scroll { x, y, dx, dy },
                    "scroll",
                    more_scrolls(req, x, y),
                )
            }
            // `Helper::right_click` clicks instead when the element has no menu action.
            "right_click" => (Op::ShowMenu(need("right_click")?), "show_menu", vec![]),
            other => return Err(err("bad_request", format!("unknown op \"{other}\""))),
        })
    }

    fn check_nonce(&self, req: &Value) -> Res<()> {
        match req.get("nonce").and_then(Value::as_str) {
            Some(n) if self.sent.contains(n) => Err(err(
                "duplicate",
                format!("nonce {n} was already used: the action is never replayed"),
            )),
            _ => Ok(()),
        }
    }

    fn spend_nonce(&mut self, req: &Value) {
        let Some(n) = req.get("nonce").and_then(Value::as_str) else {
            return;
        };
        self.sent.insert(n.to_string());
        self.sent_order.push_back(n.to_string());
        while self.sent_order.len() > 512 {
            if let Some(old) = self.sent_order.pop_front() {
                self.sent.remove(&old);
            }
        }
    }

    /// Checks and spends the nonce of a command outside `act` that has an
    /// effect. Unlike `act`, these have no window guard, so it is required.
    fn once(&mut self, req: &Value) -> Res<()> {
        if req.get("nonce").and_then(Value::as_str).is_none() {
            return Err(err("bad_request", "missing \"nonce\""));
        }
        self.check_nonce(req)?;
        self.spend_nonce(req);
        Ok(())
    }

    fn act_cmd(&mut self, req: &Value) -> Res<Value> {
        let total = Instant::now();
        let pid = u(req, "pid")? as u32;
        let op_name = req
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| err("bad_request", "missing \"op\""))?
            .to_string();
        self.check_nonce(req)?;
        // Handle-free ops (key, type with no target) still need a guarded window.
        let id = match req.get("id") {
            Some(v) if !v.is_null() => Some(parse_id(v)?),
            _ => None,
        };
        if let Some(s) = req.get("session").and_then(Value::as_str) {
            if s != self.session {
                return Err(err(
                    "wrong_session",
                    format!("ids are from session {s}; this helper is {}", self.session),
                ));
            }
        }
        let events = tools::events(req, &op_name)?;
        let points = tools::points(req, &op_name, events.as_deref())?;
        let path = match op_name.as_str() {
            "menu" => tools::menu_path(req)?,
            _ => Vec::new(),
        };
        if !points.is_empty() {
            // Hush may first move a covered window off screen, which can resize it. An empty
            // timeline does only that, so the checks below see the window the input goes to.
            let app = self.app(pid)?;
            let win = self.window(pid, req)?;
            self.platform.play(&app, &win, &[]).map_err(hush_err)?;
            self.list_windows(pid)?;
        }
        let win = self.window(pid, req)?;
        tools::check_points(req, &points, &win)?;
        // The title guard: refuse unless the window's title still has this text.
        if let Some(g) = req.get("guard_title").and_then(Value::as_str) {
            let list = self.list_windows(pid)?;
            let now = list.iter().find(|w| w.id == win.id);
            if !now.is_some_and(|w| w.title.contains(g)) {
                return Err(err(
                    "guard",
                    format!(
                        "window title {:?} no longer contains {g:?}; nothing was sent",
                        now.map(|w| w.title.clone())
                    ),
                ));
            }
        }
        let app = self.app(pid)?;

        // Fresh read before acting, recorded without delivering it.
        let t_val = Instant::now();
        let (nodes, _menus, _info) = self.raw_read(pid, &win)?;
        let reg = self.regs.entry((pid, win.id)).or_default();
        let obs = reg.observe(&nodes, false);
        let expect: Option<Sig> = match req.get("expect") {
            Some(e) => {
                let obj = e.as_object().ok_or_else(|| {
                    err(
                        "bad_request",
                        "expect must contain role, name and ctx from the planning read",
                    )
                })?;
                if obj.len() != 3
                    || !["role", "name", "ctx"]
                        .iter()
                        .all(|key| obj.contains_key(*key))
                {
                    return Err(err(
                        "bad_request",
                        "expect must contain exactly role, name and ctx",
                    ));
                }
                Some(Sig {
                    role: Role::from_word(e["role"].as_str().unwrap_or("")).ok_or_else(|| {
                        err("bad_request", "expect.role is not a known role word")
                    })?,
                    // Same normalisation as the helper's own signatures, so the
                    // `name` copied from a read (raw) compares equal to it.
                    name: clip(
                        e["name"]
                            .as_str()
                            .ok_or_else(|| err("bad_request", "expect.name must be a string"))?,
                    ),
                    ctx: e["ctx"]
                        .as_str()
                        .ok_or_else(|| err("bad_request", "expect.ctx must be a string"))?
                        .to_string(),
                })
            }
            None => None,
        };
        let mut index = None;
        let mut validated = Value::Null;
        // Test-only negative control: act on a live object whose content
        // changed. Needs the environment variable as well as the request flag.
        let unsafe_skip = req
            .get("unsafe_skip_validation")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && std::env::var_os("HUSH_HELPER_ALLOW_UNSAFE").is_some();
        if let Some(id) = id {
            let mut verdict = reg.validate(id, &nodes, &obs, expect.as_ref());
            if unsafe_skip {
                if let Verdict::Changed { current, .. } = verdict {
                    let i = obs.ids.iter().position(|x| *x == Some(id)).unwrap_or(0);
                    verdict = Verdict::Valid { index: i, current };
                }
            }
            match verdict {
                Verdict::Valid { index: i, current } => {
                    index = Some(i);
                    validated = sig_json(&current);
                }
                Verdict::Unknown => {
                    return Err(rejected("unknown", id, None, None, "ID was never issued"));
                }
                Verdict::NeverShown => {
                    return Err(rejected(
                        "never_shown",
                        id,
                        None,
                        None,
                        "the caller was never given this ID in a read",
                    ));
                }
                Verdict::Retired {
                    planned,
                    since_epoch,
                } => {
                    return Err(rejected(
                        "retired",
                        id,
                        planned.as_ref(),
                        None,
                        &format!(
                            "the object left the window at read {since_epoch}; no look-alike is substituted"
                        ),
                    ));
                }
                Verdict::Changed { planned, current } => {
                    return Err(rejected(
                        "changed",
                        id,
                        Some(&planned),
                        Some(&current),
                        "same object, different content than the caller saw",
                    ));
                }
            }
        }
        let node = index.map(|i| &nodes[i]);
        let handle: Option<Handle> = node.and_then(|n| n.handle.clone()).map(Handle::Ax);
        if id.is_some() && handle.is_none() {
            return Err(err(
                "unsupported",
                "element was read from pixels, not accessibility",
            ));
        }
        // Extra checks before a pointer click: visible, in window, in its
        // scroll clips, and no other clickable thing drawn at that point.
        if op_name == "click_point" {
            let i = index.ok_or_else(|| err("bad_request", "click_point needs an element id"))?;
            pointer_checks(&nodes, i, &win)?;
        }
        let at = match (op_name.as_str(), index) {
            ("scroll" | "hover", Some(i)) => Some(visible_center(&nodes, i, &win)?),
            // Only a fallback: without a clear point, the menu action is all there is.
            ("right_click", Some(i)) => pointer_checks(&nodes, i, &win)
                .ok()
                .and(nodes[i].frame)
                .map(|f| f.center()),
            ("hover", None) => Some(tools::point(req)?),
            _ => None,
        };
        if !points.is_empty() {
            self.pictures
                .get(&(pid, win.id))
                .ok_or_else(picture::no_picture)?
                .check(&self.platform, req, &win, &points)?;
        }
        let built = match &events {
            Some(_) => None,
            None if op_name == "hover" => None,
            None => Some(self.build_op(req, &op_name, handle.as_ref(), node, &path, at)?),
        };
        let validate_ms = ms(t_val);

        // Send once. The nonce is spent before sending: if the send errors
        // out halfway, the caller must read before deciding anything.
        self.spend_nonce(req);
        let want_settle = req.get("settle").and_then(Value::as_bool).unwrap_or(true);
        let before = self.platform.activity(&app);
        let t_perform = Instant::now();
        let mut help = None;
        let (performed, route) = match built {
            Some((op, _, _)) if op_name == "right_click" => self.right_click(&app, &win, op, at),
            Some((op, route, then)) => (self.perform_all(&app, &win, op, then), route),
            None if op_name == "hover" => {
                help = handle.as_ref().and_then(|h| self.platform.help(h));
                let hovered = self.platform.hover(&app, &win, handle.as_ref(), at);
                let route = match &hovered {
                    Ok(HoverDelivery::HelpOnly(text)) => {
                        help = Some(text.clone());
                        "help_only"
                    }
                    Ok(HoverDelivery::Action) => "hover_action",
                    Ok(HoverDelivery::Revealed) => "hover_revealed",
                    Ok(HoverDelivery::Pointer) | Err(_) => "hover",
                };
                (hovered.map(|_| ()), route)
            }
            None => {
                let played = self
                    .platform
                    .play(&app, &win, events.as_deref().unwrap_or_default());
                (played.map(|_| ()), "timeline")
            }
        };
        let perform_ms = ms(t_perform);
        let mut settle_json = Value::Null;
        let mut settle_ms = 0.0;
        if performed.is_ok() && want_settle {
            let t = Instant::now();
            let pace = self.paces.entry(pid).or_default();
            let mut s = Settle::begin(Instant::now(), before, pace.rules(Duration::from_secs(3)));
            let outcome = loop {
                let now = Instant::now();
                match s.poll(now, self.platform.activity(&app)) {
                    Poll::Done(o) => break o,
                    Poll::WaitUntil(at) => std::thread::sleep(
                        at.saturating_duration_since(now)
                            .min(Duration::from_millis(2)),
                    ),
                }
            };
            pace.learn(&outcome);
            settle_ms = ms(t);
            settle_json = json!({
                "reason": format!("{:?}", outcome.reason),
                "after_ms": outcome.after.as_secs_f64() * 1000.0,
                "events": outcome.events,
            });
        }
        if let Err(e) = performed {
            let mut v = match op_name.as_str() {
                "menu" => tools::menu_error(e),
                "select_text" => tools::select_text_error(e),
                "lane" => tools::lane_error(e),
                "show" | "show_menu" | "right_click" | "unlane" | "hand_over" => {
                    tools::action_error(e)
                }
                _ => tools::sent(e),
            };
            v["id"] = id.map_or(Value::Null, |i| json!(format!("e{i}")));
            return Ok(v);
        }
        let mut out = json!({
            "ok": true,
            "performed": route,
            "id": id.map(|i| format!("e{i}")),
            "validated": validated,
            "help": help,
            "timing": {
                "validate_ms": validate_ms,
                "perform_ms": perform_ms,
                "settle_ms": settle_ms,
            },
            "settle": settle_json,
        });
        if req.get("observe").and_then(Value::as_bool).unwrap_or(false) {
            let mut r = req.clone();
            r["deliver"] = json!(true);
            let t = Instant::now();
            // The action was already performed. A failed after-read must not
            // turn this into an error reply that looks like "nothing was
            // sent": report the action as done and the read as failed.
            match self.read_cmd(&r) {
                Ok(after) => out["after"] = after,
                Err(e) => out["after_error"] = e["error"].clone(),
            }
            out["timing"]["observe_ms"] = json!(ms(t));
        }
        out["timing"]["total_ms"] = json!(ms(total));
        Ok(out)
    }

    fn recording(&self, req: &Value) -> Res<u64> {
        let id = u(req, "recording")?;
        if self.recordings.contains(&id) {
            Ok(id)
        } else {
            Err(err("not_found", format!("no recording {id} is running")))
        }
    }

    fn handle(&mut self, req: &Value) -> Res<Value> {
        let cmd = req
            .get("cmd")
            .and_then(Value::as_str)
            .ok_or_else(|| err("bad_request", "missing \"cmd\""))?;
        match cmd {
            "ping" => Ok(json!({"ok": true, "session": self.session, "pid": std::process::id()})),
            "apps" => {
                let query = req.get("query").and_then(Value::as_str);
                let list = self.platform.apps(query).map_err(hush_err)?;
                self.apps = list
                    .iter()
                    .filter_map(|a| a.pid.map(|p| (p, a.clone())))
                    .collect();
                Ok(json!({"ok": true, "apps": list.iter().map(|a| json!({
                    "name": a.name, "pid": a.pid, "id": a.id, "frontmost": a.frontmost,
                })).collect::<Vec<_>>()}))
            }
            "windows" => {
                let pid = u(req, "pid")? as u32;
                let list = self.list_windows(pid)?;
                Ok(json!({"ok": true, "windows": list.iter().map(|w| json!({
                    "id": w.id, "title": w.title, "main": w.main, "minimized": w.minimized,
                    "frame": [w.frame.x, w.frame.y, w.frame.w, w.frame.h],
                })).collect::<Vec<_>>()}))
            }
            "read" => self.read_cmd(req),
            "pages" => {
                let pid = u(req, "pid")? as u32;
                let win = self.window(pid, req)?;
                let mut reply = pages::pages(pid, &win).map_err(hush_err)?;
                reply["ok"] = json!(true);
                Ok(reply)
            }
            // Every `Err` from `act_cmd` is a refusal before anything was
            // performed, so say so explicitly: a caller can then treat any
            // other failure reply as "unclear whether it went out". Errors
            // after `perform` come back as `Ok` with `sent: true`.
            "act" => self.act_cmd(req).map_err(not_sent),
            "menus" => {
                let app = self.app(u(req, "pid")? as u32)?;
                tools::menus(&self.platform, &app)
            }
            "press_menu" => {
                let app = self.app(u(req, "pid")? as u32).map_err(not_sent)?;
                let path = tools::menu_path(req).map_err(not_sent)?;
                self.once(req).map_err(not_sent)?;
                self.platform
                    .press_menu(&app, &path)
                    .map_err(tools::menu_error)?;
                Ok(json!({"ok": true}))
            }
            "see" => {
                let pid = u(req, "pid")? as u32;
                // Listed afresh: the reply reports the window's size.
                self.list_windows(pid)?;
                let win = self.window(pid, req)?;
                let id = self.next_picture;
                self.next_picture += 1;
                let (reply, picture) = tools::see(&self.platform, req, &win, id)?;
                self.pictures.insert((pid, win.id), picture);
                Ok(reply)
            }
            "script" => {
                self.once(req).map_err(not_sent)?;
                tools::script(&self.platform, req).map_err(not_sent)
            }
            "open" => {
                self.once(req).map_err(not_sent)?;
                tools::open(&self.platform, req).map_err(not_sent)
            }
            "record_start" => {
                let pid = u(req, "pid")? as u32;
                let win = self.window(pid, req)?;
                let id = self.platform.record_start(&win).map_err(hush_err)?;
                self.recordings.insert(id);
                Ok(json!({"ok": true, "recording": id}))
            }
            "record_stop" => {
                let id = self.recording(req)?;
                let reply = tools::record_stop(&self.platform, req, id)?;
                self.recordings.remove(&id);
                Ok(reply)
            }
            "record_cancel" => {
                let id = self.recording(req)?;
                self.platform.record_cancel(id);
                self.recordings.remove(&id);
                Ok(json!({"ok": true}))
            }
            "registry" => {
                let pid = u(req, "pid")? as u32;
                let win = self.window(pid, req)?;
                let reg = self.regs.entry((pid, win.id)).or_default();
                Ok(
                    json!({"ok": true, "session": self.session, "window": win.id,
                    "epoch": reg.epoch(), "live": reg.live_len(), "retired": reg.retired_len()}),
                )
            }
            "forget" => {
                let pid = u(req, "pid")? as u32;
                self.regs.retain(|(p, _), _| *p != pid);
                Ok(json!({"ok": true}))
            }
            "quit" => Ok(json!({"ok": true, "quit": true})),
            other => Err(err("bad_request", format!("unknown cmd \"{other}\""))),
        }
    }
}

/// Marks a refusal that came before anything was performed; an error that
/// already says whether it was sent keeps its answer.
fn not_sent(mut e: Value) -> Value {
    if e.get("sent").is_none() {
        e["sent"] = json!(false);
    }
    e
}

fn rejected(kind: &str, id: u64, planned: Option<&Sig>, current: Option<&Sig>, why: &str) -> Value {
    json!({
        "ok": false,
        "sent": false,
        "error": {"kind": "rejected", "reason": kind, "message": why},
        "id": format!("e{id}"),
        "planned": planned.map(sig_json),
        "current": current.map(sig_json),
    })
}

fn node_json(
    i: usize,
    n: &Node<Option<Element>>,
    obs: &Observation,
    new: bool,
    compact: bool,
) -> Value {
    let dup = obs.dups[i];
    let sig = &obs.sigs[i];
    let id = obs.ids[i];
    let value = if n.role == Role::SecureField {
        None
    } else {
        n.value
            .as_ref()
            .map(|v| v.chars().take(300).collect::<String>())
    };
    let mut v = json!({
        "i": i,
        "id": id.map(|x| format!("e{x}")),
        "kind": if n.handle.is_some() { "ax" } else { "seen" },
        "role": n.role.word(),
        "name": n.name,
        "value": value,
        "frame": frame_json(n.frame),
        "states": state_names(n.states),
        "actions": action_names(n.actions),
        "parent": n.parent,
        "new": new && !dup,
        "dup": dup,
        "unread": n.unread,
        "sig": sig.digest(),
    });
    if !compact {
        v["ctx"] = json!(sig.ctx);
    }
    v
}

/// A caller that leaves without stopping its recordings must not leave them running.
impl Drop for Helper {
    fn drop(&mut self) {
        for id in self.recordings.drain() {
            self.platform.record_cancel(id);
        }
    }
}

/// Ends what outlives a terminated process: a JavaScript script still running in `osascript`,
/// and the frames of a recording, which show the user's screen.
fn leave_nothing_running() {
    let pid = std::process::id().to_string();
    let _ = std::process::Command::new("/usr/bin/pkill")
        .args(["-KILL", "-P", &pid, "osascript"])
        .status();
    // Hush names its frame folders this way (record.rs, pinned).
    let ours = format!("hush-recording-{pid}-");
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&ours) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn main() {
    // Hush starts this program again with this argument to hold the lane's
    // off-screen display, so the display goes away when the lane empties.
    if std::env::args().nth(1).as_deref() == Some("lane-display") {
        if let Err(e) = hush_macos::serve_lane_display() {
            eprintln!("{e}");
            std::process::exit(1);
        }
        return;
    }
    // Likewise for a one-shot measurement that Hush's background hover needs.
    if std::env::args().nth(1).as_deref() == Some("hover-marker") {
        let wait_for = std::env::args().nth(2).and_then(|id| id.parse().ok());
        match hush_macos::hover_marker(wait_for) {
            Some((window, region)) => println!("{window} {region}"),
            None => std::process::exit(1),
        }
        return;
    }
    if let Ok(program) = std::env::current_exe() {
        hush_macos::use_lane_program(program);
    }
    // SAFETY: installing a handler that only stores to an atomic.
    unsafe {
        libc::signal(libc::SIGTERM, on_signal as *const () as usize);
        libc::signal(libc::SIGINT, on_signal as *const () as usize);
    }
    // Hush moves some windows to an off-screen lane; give them back on exit.
    std::thread::spawn(|| {
        loop {
            if TERMINATED.load(Ordering::SeqCst) {
                leave_nothing_running();
                hush_macos::release_lane();
                std::process::exit(130);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    });

    let mut helper = match Helper::new() {
        Ok(h) => h,
        Err(e) => {
            println!("{e}");
            std::process::exit(2);
        }
    };
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                let _ = writeln!(out, "{}", err("bad_request", e.to_string()));
                let _ = out.flush();
                continue;
            }
        };
        let t = Instant::now();
        let quitting = req.get("cmd").and_then(Value::as_str) == Some("quit");
        let mut resp = match helper.handle(&req) {
            Ok(v) | Err(v) => v,
        };
        if let Some(tag) = req.get("tag") {
            resp["tag"] = tag.clone();
        }
        resp["helper_ms"] = json!(ms(t));
        let _ = writeln!(out, "{resp}");
        let _ = out.flush();
        if quitting {
            break;
        }
    }
    // Dropping the platform releases the lane.
    drop(helper);
}
