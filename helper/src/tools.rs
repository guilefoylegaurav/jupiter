//! Hush tools that do not act on one element: argument parsing for the
//! window-point, timeline and menu ops of `act`, and the commands that read
//! menus, take pictures, run scripts, open apps and record.
//!
//! Nothing here decides whether a tool is *allowed*: the caller does.

use std::path::Path;
use std::time::Duration;

use hush_core::caption::Caption;
use hush_core::cursor::{Gesture, Mark};
use hush_core::{
    AppInfo, Button, Input, Opening, Platform, Rect, ScriptLanguage, Timed, WindowInfo, timeline,
};
use hush_macos::MacPlatform;
use serde_json::{Value, json};

use crate::picture::Picture;
use crate::{Res, err, hush_err};

/// Widest picture `see` returns unless the caller asks for less.
const SEE_MAX_WIDTH: u64 = 1200;
/// How far the window may differ from the planned size, in points.
const SIZE_SLACK: f64 = 1.0;

fn text<'a>(req: &'a Value, key: &str) -> Res<&'a str> {
    req.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| err("bad_request", format!("missing text \"{key}\"")))
}

fn number(req: &Value, key: &str) -> Res<f64> {
    req.get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .ok_or_else(|| err("bad_request", format!("missing number \"{key}\"")))
}

/// `[a, b, ...]` as exactly `N` numbers.
fn numbers<const N: usize>(req: &Value, key: &str) -> Res<[f64; N]> {
    req.get(key)
        .and_then(Value::as_array)
        .and_then(|a| a.iter().map(Value::as_f64).collect::<Option<Vec<_>>>())
        .and_then(|v| v.try_into().ok())
        .ok_or_else(|| err("bad_request", format!("\"{key}\" must be {N} numbers")))
}

/// A list of strings; an absent key is an empty list, anything else is refused.
fn strings(req: &Value, key: &str) -> Res<Vec<String>> {
    match req.get(key) {
        None => Ok(Vec::new()),
        Some(v) => v
            .as_array()
            .and_then(|a| a.iter().map(|s| s.as_str().map(str::to_owned)).collect())
            .ok_or_else(|| err("bad_request", format!("\"{key}\" must be a list of text"))),
    }
}

pub fn button(req: &Value) -> Res<Button> {
    match req.get("button").map(Value::as_str) {
        None | Some(Some("left")) => Ok(Button::Left),
        Some(Some("right")) => Ok(Button::Right),
        Some(_) => Err(err("bad_request", "button must be \"left\" or \"right\"")),
    }
}

pub fn point(req: &Value) -> Res<(f64, f64)> {
    Ok((number(req, "x")?, number(req, "y")?))
}

/// Menu titles from the menu bar down, like `["File", "Export", "PDF…"]`.
pub fn menu_path(req: &Value) -> Res<Vec<String>> {
    let path = strings(req, "path")?;
    if path.len() < 2 {
        return Err(err(
            "bad_request",
            "path must name a menu and an item, like [\"File\", \"New\"]",
        ));
    }
    Ok(path)
}

/// The scheduled events of `drag` and `timeline`; `None` for any other op.
pub fn events(req: &Value, op: &str) -> Res<Option<Vec<Timed>>> {
    match op {
        "drag" => {
            let [x1, y1] = numbers(req, "from")?;
            let [x2, y2] = numbers(req, "to")?;
            Ok(Some(timeline::drag((x1, y1), (x2, y2))))
        }
        "timeline" => timeline::parse(&strings(req, "events")?)
            .map(Some)
            .map_err(|m| err("bad_request", m)),
        _ => Ok(None),
    }
}

/// Every window point the op would touch.
pub fn points(req: &Value, op: &str, events: Option<&[Timed]>) -> Res<Vec<(f64, f64)>> {
    let bare_hover = op == "hover" && req.get("id").is_none_or(Value::is_null);
    if matches!(op, "click_at" | "scroll_at") || bare_hover {
        return Ok(vec![point(req)?]);
    }
    Ok(events
        .unwrap_or_default()
        .iter()
        .filter_map(|e| match e.input {
            Input::PointerDown { x, y, .. }
            | Input::PointerUp { x, y, .. }
            | Input::PointerMove { x, y } => Some((x, y)),
            Input::KeyDown(_) | Input::KeyUp(_) => None,
        })
        .collect())
}

/// A bare point has no object to validate, so the caller must say how big the
/// window was when it chose the point: a resized window has moved its
/// contents. `win` must be freshly listed.
pub fn check_points(req: &Value, points: &[(f64, f64)], win: &WindowInfo) -> Res<()> {
    if points.is_empty() {
        return Ok(());
    }
    let [w, h] = numbers(req, "expect_size")?;
    if (w - win.frame.w).abs() > SIZE_SLACK || (h - win.frame.h).abs() > SIZE_SLACK {
        return Err(err(
            "guard",
            format!(
                "the window is now {}x{}, not {w}x{h}; nothing was sent",
                win.frame.w, win.frame.h
            ),
        ));
    }
    if win.minimized {
        return Err(err("guard", "the window is minimized; nothing was sent"));
    }
    match points
        .iter()
        .find(|(x, y)| *x < 0.0 || *y < 0.0 || *x >= win.frame.w || *y >= win.frame.h)
    {
        Some((x, y)) => Err(err(
            "not_visible",
            format!("point {x},{y} is outside the window; nothing was sent"),
        )),
        None => Ok(()),
    }
}

pub fn menus(platform: &MacPlatform, app: &AppInfo) -> Res<Value> {
    let list = platform.menus(app).map_err(hush_err)?;
    Ok(json!({"ok": true, "menus": list.iter().map(|m| json!({
        "path": m.path, "shortcut": m.shortcut, "enabled": m.enabled,
    })).collect::<Vec<_>>()}))
}

/// A JPEG of the window or a window-relative `region`, never wider than its size in points.
/// The picture is returned too, so a later input at a point can be checked against it.
pub fn see(
    platform: &MacPlatform,
    req: &Value,
    win: &WindowInfo,
    id: u64,
) -> Res<(Value, Picture)> {
    let region = match req.get("region") {
        None => Rect {
            x: 0.0,
            y: 0.0,
            w: win.frame.w,
            h: win.frame.h,
        },
        Some(_) => {
            let [x, y, w, h] = numbers(req, "region")?;
            Rect { x, y, w, h }
        }
    };
    if region.x < 0.0
        || region.y < 0.0
        || region.is_empty()
        || region.x + region.w > win.frame.w + SIZE_SLACK
        || region.y + region.h > win.frame.h + SIZE_SLACK
    {
        return Err(err("bad_request", "region must lie inside the window"));
    }
    let limit = req
        .get("max_width")
        .and_then(Value::as_u64)
        .unwrap_or(SEE_MAX_WIDTH)
        .clamp(1, SEE_MAX_WIDTH);
    let width = (limit as f64).min(region.w.round().max(1.0)) as u32;
    let image = platform
        .capture(win, Some(region), width)
        .map_err(hush_err)?;
    let reply = json!({
        "ok": true,
        "window": win.id,
        "picture": id,
        "jpeg": base64(&image.jpeg),
        "region": [region.x, region.y, region.w, region.h],
        "window_size": [win.frame.w, win.frame.h],
    });
    Ok((reply, Picture::new(id, region, width, &image)?))
}

/// Standard base64, for the picture inside a JSON reply.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let byte = |i: usize| u32::from(chunk.get(i).copied().unwrap_or(0));
        let n = byte(0) << 16 | byte(1) << 8 | byte(2);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Runs AppleScript or JXA. It can do anything the user can, so the caller
/// must have the user's approval for this exact source.
pub fn script(platform: &MacPlatform, req: &Value) -> Res<Value> {
    let source = text(req, "source")?;
    let language = match text(req, "language")? {
        "applescript" => ScriptLanguage::AppleScript,
        "javascript" => ScriptLanguage::JavaScript,
        _ => {
            return Err(err(
                "bad_request",
                "language must be \"applescript\" or \"javascript\"",
            ));
        }
    };
    // Hush's macOS backend runs the source as is and ignores the app.
    let app = AppInfo {
        name: String::new(),
        pid: None,
        id: None,
        path: None,
        frontmost: false,
    };
    let output = platform.script(&app, source, language).map_err(sent)?;
    Ok(json!({"ok": true, "output": output}))
}

/// Opens one exact installed app, chosen by the bundle `id` that `apps` gave.
pub fn open(platform: &MacPlatform, req: &Value) -> Res<Value> {
    let id = text(req, "id")?;
    let name = text(req, "name")?;
    let env = match req.get("env") {
        None => Vec::new(),
        Some(v) => v
            .as_object()
            .and_then(|o| {
                o.iter()
                    .map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
                    .collect()
            })
            .ok_or_else(|| err("bad_request", "env must map names to text"))?,
    };
    let opening = Opening {
        args: strings(req, "args")?,
        env,
        new_instance: req
            .get("new_instance")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };
    let app = platform
        .apps(Some(name))
        .map_err(hush_err)?
        .into_iter()
        .find(|a| a.id.as_deref() == Some(id))
        .ok_or_else(|| err("not_found", format!("no installed app {name} with id {id}")))?;
    platform.open(&app, &opening).map_err(sent)?;
    Ok(json!({"ok": true}))
}

pub fn record_stop(platform: &MacPlatform, req: &Value, id: u64) -> Res<Value> {
    let out = Path::new(text(req, "out")?);
    if !out.is_absolute() || out.exists() {
        return Err(err(
            "bad_request",
            "out must be an absolute path to a file that does not exist yet",
        ));
    }
    let list = |key: &str| {
        req.get(key)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let marks = list("marks").iter().map(mark).collect::<Res<Vec<_>>>()?;
    let captions = list("captions")
        .iter()
        .map(|c| {
            Ok(Caption {
                at: millis(c, "at_ms")?,
                text: text(c, "text")?.to_owned(),
            })
        })
        .collect::<Res<Vec<_>>>()?;
    let label = req.get("label").and_then(Value::as_str).unwrap_or("");
    let summary = platform
        .record_stop(id, &marks, &captions, label, out)
        .map_err(hush_err)?;
    Ok(json!({"ok": true, "summary": summary}))
}

fn mark(v: &Value) -> Res<Mark> {
    let (x, y) = point(v)?;
    let gesture = match text(v, "gesture")? {
        "click" => Gesture::Click,
        "point" => Gesture::Point,
        "drag" => {
            let [tx, ty] = numbers(v, "to")?;
            Gesture::Drag {
                to: (tx, ty),
                until: millis(v, "until_ms")?,
            }
        }
        _ => {
            return Err(err(
                "bad_request",
                "gesture must be \"click\", \"point\" or \"drag\"",
            ));
        }
    };
    Ok(Mark {
        at: millis(v, "at_ms")?,
        x,
        y,
        gesture,
    })
}

fn millis(v: &Value, key: &str) -> Res<Duration> {
    Duration::try_from_secs_f64(number(v, key)? / 1000.0)
        .map_err(|_| err("bad_request", format!("\"{key}\" must be a time in ms")))
}

/// An error from something already started: it may have had an effect.
pub fn sent(e: hush_core::Error) -> Value {
    let mut v = hush_err(e);
    v["sent"] = json!(true);
    v
}

/// macOS refuses an accessibility action the element does not have before
/// doing anything, so `Unsupported` means nothing was sent.
pub fn action_error(e: hush_core::Error) -> Value {
    let refused = matches!(e, hush_core::Error::Unsupported(_));
    let mut v = sent(e);
    v["sent"] = json!(!refused);
    v
}

/// Hush refuses to move a window aside in these cases before it opens or moves any. Other
/// failures can come after that. The texts are those of the pinned Hush.
pub fn lane_error(e: hush_core::Error) -> Value {
    let refused = matches!(&e, hush_core::Error::Unsupported(m)
        if m.starts_with("the user is in ")
            || m.starts_with("your own ")
            || m.contains(" has one window and the user can see it"));
    let mut v = sent(e);
    v["sent"] = json!(!refused);
    v
}

/// Hush looks for the passage before it selects anything, so a missing or repeated one only
/// moved the focus into the field. The texts are those of the pinned Hush.
pub fn select_text_error(e: hush_core::Error) -> Value {
    let refused = match &e {
        hush_core::Error::Unsupported(_) => true,
        hush_core::Error::Failed(m) => m == "text not found" || m == "choose a unique passage",
        _ => false,
    };
    let mut v = sent(e);
    v["sent"] = json!(!refused);
    v
}

/// Hush looks up the whole menu path and checks the item is enabled before
/// pressing anything, so either failure means nothing was sent. The disabled
/// case has no error kind of its own; the text is that of the pinned Hush.
pub fn menu_error(e: hush_core::Error) -> Value {
    let refused = match &e {
        hush_core::Error::NotFound(_) => true,
        hush_core::Error::Failed(m) => m.ends_with("is disabled right now"),
        _ => false,
    };
    let mut v = sent(e);
    v["sent"] = json!(!refused);
    v
}
