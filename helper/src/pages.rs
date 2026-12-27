//! Whether the web pages in a window are still loading.
//!
//! Hush keeps its accessibility elements private, so this finds the window again by its
//! window server id and walks only the browser's own controls: it stops at each web area
//! and never reads page content. Chromium and WebKit report `AXLoaded`, `AXElementBusy`
//! and `AXLoadingProgress` on a web area (checked in Chrome, 2026-12-27). Before a new
//! page commits, Chrome shows no page area at all; the caller decides what that means.

use std::ffi::{CStr, c_void};
use std::ptr::{self, NonNull};
use std::sync::OnceLock;

use hush_core::{Error, Rect, WindowInfo};
use objc2_application_services::{AXError, AXUIElement, AXValue, AXValueType};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFNumber, CFRetained, CFString, CFType, CGPoint, CGSize,
};
use serde_json::{Value, json};

/// Browser chrome is a few hundred items; past this the walk is reported incomplete.
const MAX_ITEMS: usize = 3000;
const MAX_DEPTH: usize = 40;

/// One web area: its frame on screen, and what it says about loading.
struct Page {
    frame: Option<Rect>,
    loaded: Option<bool>,
    busy: Option<bool>,
    progress: Option<f64>,
}

/// `{"window_found","complete","title","pages":[{"frame","loaded","busy","progress"}]}`.
/// Frames are relative to the window's corner. A window that cannot be identified by its
/// id is reported as not found, never guessed; `complete` is false when the walk stopped
/// early, so a missing page area then proves nothing.
pub fn pages(pid: u32, win: &WindowInfo) -> hush_core::Result<Value> {
    let pid = i32::try_from(pid).map_err(|_| Error::NotFound("invalid application pid".into()))?;
    // SAFETY: creating an app element has no preconditions; a dead PID fails on use.
    let app = unsafe { AXUIElement::new_application(pid) };
    let Some(window) = find_window(&app, win.id)? else {
        return Ok(json!({ "window_found": false, "complete": false, "title": null, "pages": [] }));
    };
    let Some(origin) = frame(&window)? else {
        return Ok(json!({ "window_found": false, "complete": false, "title": null, "pages": [] }));
    };
    let title = string(&window, "AXTitle")?;
    let mut found = Vec::new();
    let complete = walk(&window, &mut found)?;
    let pages: Vec<Value> = found
        .iter()
        .map(|page| {
            json!({
                "frame": page.frame.map(|f| [f.x - origin.x, f.y - origin.y, f.w, f.h]),
                "loaded": page.loaded,
                "busy": page.busy,
                "progress": page.progress,
            })
        })
        .collect();
    Ok(json!({ "window_found": true, "complete": complete, "title": title, "pages": pages }))
}

/// The app's window with this window server id.
fn find_window(app: &AXUIElement, id: u64) -> hush_core::Result<Option<CFRetained<AXUIElement>>> {
    let mut candidates = elements(app, "AXWindows")?;
    // Windows on other desktops are missing from AXWindows; the main one is not.
    for attribute in ["AXMainWindow", "AXFocusedWindow"] {
        if let Some(extra) = element(app, attribute)? {
            candidates.push(extra);
        }
    }
    Ok(candidates
        .into_iter()
        .find(|candidate| window_id(candidate).is_some_and(|found| u64::from(found) == id)))
}

type GetWindow = unsafe extern "C" fn(*const AXUIElement, *mut u32) -> AXError;

const APPLICATION_SERVICES: &CStr =
    c"/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices";

/// The window server id behind an AX window, through the private call Hush also uses
/// (`hush-macos/src/private.rs`). None when the symbol is missing or the call fails.
fn window_id(window: &AXUIElement) -> Option<u32> {
    static FUNCTION: OnceLock<Option<GetWindow>> = OnceLock::new();
    let function = (*FUNCTION.get_or_init(|| {
        // SAFETY: dlopen and dlsym take valid C strings; a null result is handled.
        let pointer = unsafe {
            let handle = libc::dlopen(
                APPLICATION_SERVICES.as_ptr(),
                libc::RTLD_LAZY | libc::RTLD_GLOBAL,
            );
            if handle.is_null() {
                return None;
            }
            libc::dlsym(handle, c"_AXUIElementGetWindow".as_ptr())
        };
        // SAFETY: the symbol has this signature on every macOS since 10.x.
        (!pointer.is_null())
            .then(|| unsafe { std::mem::transmute::<*mut c_void, GetWindow>(pointer) })
    }))?;
    let mut id = 0;
    // SAFETY: the element is live for the call and `id` is a valid out-pointer.
    let status = unsafe { function(window, &mut id) };
    (status == AXError::Success && id != 0).then_some(id)
}

/// Every web area under `root`, without entering any of them. False when the walk
/// stopped at its limit.
fn walk(root: &AXUIElement, found: &mut Vec<Page>) -> hush_core::Result<bool> {
    let mut stack: Vec<(CFRetained<AXUIElement>, usize)> = elements(root, "AXChildren")?
        .into_iter()
        .map(|child| (child, 1))
        .collect();
    let mut visited = 0;
    while let Some((item, depth)) = stack.pop() {
        visited += 1;
        if visited > MAX_ITEMS {
            return Ok(false);
        }
        if string(&item, "AXRole")?.as_deref() == Some("AXWebArea") {
            found.push(Page {
                frame: frame(&item)?,
                loaded: attribute(&item, "AXLoaded")?.as_deref().and_then(boolean),
                busy: attribute(&item, "AXElementBusy")?
                    .as_deref()
                    .and_then(boolean),
                progress: attribute(&item, "AXLoadingProgress")?
                    .as_deref()
                    .and_then(number),
            });
            continue;
        }
        if depth >= MAX_DEPTH {
            return Ok(false);
        }
        stack.extend(
            elements(&item, "AXChildren")?
                .into_iter()
                .map(|child| (child, depth + 1)),
        );
    }
    Ok(true)
}

/// An attribute's value; None only when the item does not have it. Anything else that
/// goes wrong is an error, so the caller never mistakes it for a page that has loaded.
fn attribute(item: &AXUIElement, name: &str) -> hush_core::Result<Option<CFRetained<CFType>>> {
    let name = CFString::from_str(name);
    let mut out: *const CFType = ptr::null();
    // SAFETY: `out` is a valid out-pointer; a successful copy transfers ownership.
    let status = unsafe { item.copy_attribute_value(&name, NonNull::from(&mut out)) };
    let value = NonNull::new(out.cast_mut()).map(|value| {
        // SAFETY: a non-null result is an owned CF reference.
        unsafe { CFRetained::from_raw(value) }
    });
    match status {
        AXError::Success => Ok(value),
        AXError::NoValue | AXError::AttributeUnsupported | AXError::NotImplemented => Ok(None),
        AXError::APIDisabled => Err(Error::Permission(
            "Accessibility access was turned off".into(),
        )),
        AXError::InvalidUIElement => Err(Error::Stale("the window changed while reading".into())),
        AXError::CannotComplete => Err(Error::Failed("the app did not answer in time".into())),
        other => Err(Error::Failed(format!(
            "reading the window failed ({})",
            other.0
        ))),
    }
}

fn string(item: &AXUIElement, name: &str) -> hush_core::Result<Option<String>> {
    Ok(attribute(item, name)?
        .and_then(|value| value.downcast_ref::<CFString>().map(ToString::to_string)))
}

fn element(item: &AXUIElement, name: &str) -> hush_core::Result<Option<CFRetained<AXUIElement>>> {
    Ok(attribute(item, name)?.and_then(|value| value.downcast::<AXUIElement>().ok()))
}

fn elements(item: &AXUIElement, name: &str) -> hush_core::Result<Vec<CFRetained<AXUIElement>>> {
    let Some(value) = attribute(item, name)? else {
        return Ok(Vec::new());
    };
    let Some(array) = value.downcast_ref::<CFArray>() else {
        return Ok(Vec::new());
    };
    // SAFETY: an AXChildren or AXWindows array holds CF objects.
    let array: &CFArray<CFType> = unsafe { array.cast_unchecked() };
    Ok(array
        .iter()
        .filter_map(|child| child.downcast::<AXUIElement>().ok())
        .collect())
}

fn frame(item: &AXUIElement) -> hush_core::Result<Option<Rect>> {
    let position = attribute(item, "AXPosition")?.and_then(|value| point(&value));
    let size = attribute(item, "AXSize")?.and_then(|value| size(&value));
    Ok(position.zip(size).map(|(p, s)| Rect {
        x: p.x,
        y: p.y,
        w: s.width,
        h: s.height,
    }))
}

fn boolean(value: &CFType) -> Option<bool> {
    if let Some(b) = value.downcast_ref::<CFBoolean>() {
        return Some(b.as_bool());
    }
    value
        .downcast_ref::<CFNumber>()
        .and_then(CFNumber::as_i64)
        .map(|n| n != 0)
}

fn number(value: &CFType) -> Option<f64> {
    value.downcast_ref::<CFNumber>().and_then(CFNumber::as_f64)
}

fn point(value: &CFType) -> Option<CGPoint> {
    let mut out = CGPoint { x: 0.0, y: 0.0 };
    ax_value(value, AXValueType::CGPoint, NonNull::from(&mut out).cast()).then_some(out)
}

fn size(value: &CFType) -> Option<CGSize> {
    let mut out = CGSize {
        width: 0.0,
        height: 0.0,
    };
    ax_value(value, AXValueType::CGSize, NonNull::from(&mut out).cast()).then_some(out)
}

fn ax_value(value: &CFType, kind: AXValueType, out: NonNull<c_void>) -> bool {
    let Some(v) = value.downcast_ref::<AXValue>() else {
        return false;
    };
    // SAFETY: `out` points at a value of the C type that `kind` names, and
    // AXValueGetValue checks the stored type before writing.
    unsafe { v.r#type() == kind && v.value(kind, out) }
}
