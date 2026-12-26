//! Ask every inspected app for its accessibility content, not just web apps.
//!
//! These are app-wide opt-ins, not macOS permission requests. Native apps can keep
//! enhanced accessibility enabled until they exit; do not toggle it off after a read.

use std::collections::{HashMap, HashSet};
use std::ptr::{self, NonNull};
use std::time::{Duration, Instant};

use hush_core::{Error, Node, Role, States};
use hush_macos::Handle;
use objc2_application_services::{AXError, AXUIElement};
use objc2_core_foundation::{CFBoolean, CFRetained, CFString, CFType};
use serde_json::{Value, json};

const MANUAL: &str = "AXManualAccessibility";
const ENHANCED: &str = "AXEnhancedUserInterface";
// MacPlatform sets the system-wide AX messaging timeout to 1.5 s.
/// Wait on a first window read or an opt-in attempt; ordinary cached reads stay cheap.
pub const CONTENT_WAIT: Duration = Duration::from_millis(1000);
pub const CONTENT_POLL: Duration = Duration::from_millis(50);
/// Only opt-in requests retry, never app input. A cold/busy app gets bounded recovery
/// on later explicit reads without paying the same timeout on every read.
const RETRY_DELAY: Duration = Duration::from_secs(2);
const REQUEST_LIMIT: u8 = 3;

#[derive(Default)]
pub struct Accessibility {
    apps: HashMap<u32, Requests>,
}

struct Requests {
    manual: FlagRequest,
    enhanced: Option<FlagRequest>,
    attempts: u8,
    retry_after: Option<Instant>,
}

struct FlagRequest {
    /// None when already enabled, or when the initial read timed out.
    set_error: Option<i32>,
    read_error: i32,
    enabled: Option<bool>,
}

impl Accessibility {
    pub fn retain(&mut self, alive: &HashSet<u32>) {
        self.apps.retain(|pid, _| alive.contains(pid));
    }

    /// Hush's window discovery enables Chromium/Electron first. Reuse flags that
    /// already read true, preserving Hush's browser readiness timing and ownership.
    /// Unsupported flags and timeouts are cached diagnostics, not failed tree reads.
    pub fn request(&mut self, pid: u32) -> hush_core::Result<bool> {
        let attempts = match self.apps.get(&pid) {
            Some(state) => {
                if state.attempts >= REQUEST_LIMIT
                    || state.retry_after.is_none_or(|at| Instant::now() < at)
                {
                    return Ok(false);
                }
                state.attempts + 1
            }
            None => 1,
        };
        let manual = request_flag(pid, MANUAL)?;
        let enhanced = if manual.accepted() || manual.timed_out() {
            None
        } else {
            Some(request_flag(pid, ENHANCED)?)
        };
        let timed_out = manual.timed_out() || enhanced.as_ref().is_some_and(FlagRequest::timed_out);
        let retry_after = timed_out.then(|| Instant::now() + RETRY_DELAY);
        self.apps.insert(
            pid,
            Requests {
                manual,
                enhanced,
                attempts,
                retry_after,
            },
        );
        Ok(true)
    }

    /// An empty list is not a reason to override an accepted manual opt-in.
    /// Native opaque editor surfaces still get a bounded first-read wait.
    pub fn needs_content(&self, pid: u32, nodes: &[Node<Handle>]) -> bool {
        let manual_accepted = self
            .apps
            .get(&pid)
            .is_some_and(|state| state.manual.accepted());
        opaque_surface(nodes, manual_accepted)
    }

    /// Diagnostic facts only. Neither a successful set nor a true readback proves
    /// that the app exposes useful document content; the snapshot is that evidence.
    pub fn report(&self, pid: u32) -> Value {
        self.apps.get(&pid).map_or(Value::Null, |requests| {
            json!({
                "manual": requests.manual.report(),
                "enhanced": requests.enhanced.as_ref().map(FlagRequest::report),
                "attempts": requests.attempts,
                "retry_pending": requests.retry_after.is_some() && requests.attempts < REQUEST_LIMIT,
            })
        })
    }
}

impl FlagRequest {
    fn accepted(&self) -> bool {
        self.set_error == Some(AXError::Success.0) || self.enabled == Some(true)
    }

    fn timed_out(&self) -> bool {
        self.set_error == Some(AXError::CannotComplete.0)
            || self.read_error == AXError::CannotComplete.0
    }

    fn report(&self) -> Value {
        json!({
            "set_error": self.set_error,
            "read_error": self.read_error,
            "enabled": self.enabled,
        })
    }
}

fn request_flag(pid: u32, attribute: &str) -> hush_core::Result<FlagRequest> {
    let pid = i32::try_from(pid).map_err(|_| Error::NotFound("invalid application pid".into()))?;
    // SAFETY: creating an app element has no preconditions; a dead PID fails on use.
    let app = unsafe { AXUIElement::new_application(pid) };
    let name = CFString::from_str(attribute);
    let (read_error, enabled) = read_flag(&app, &name)?;
    if enabled == Some(true) || read_error == AXError::CannotComplete.0 {
        return Ok(FlagRequest {
            set_error: None,
            read_error,
            enabled,
        });
    }
    // SAFETY: name and the CFBoolean remain live for this call.
    let set_error = unsafe { app.set_attribute_value(&name, CFBoolean::new(true)) };
    check_access(set_error)?;
    let (read_error, enabled) = read_flag(&app, &name)?;
    Ok(FlagRequest {
        set_error: Some(set_error.0),
        read_error,
        enabled,
    })
}

fn read_flag(app: &AXUIElement, name: &CFString) -> hush_core::Result<(i32, Option<bool>)> {
    let mut value: *const CFType = ptr::null();
    // SAFETY: value is a valid out-pointer; a successful copy transfers ownership.
    let status = unsafe { app.copy_attribute_value(name, NonNull::from(&mut value)) };
    let value = NonNull::new(value.cast_mut()).map(|value| {
        // SAFETY: a non-null result is an owned CF reference, including on failure.
        unsafe { CFRetained::from_raw(value) }
    });
    let enabled = if status == AXError::Success {
        value
            .as_ref()
            .and_then(|value| value.downcast_ref::<CFBoolean>().map(|value| value.value()))
    } else {
        None
    };
    check_access(status)?;
    Ok((status.0, enabled))
}

fn check_access(status: AXError) -> hush_core::Result<()> {
    // Some native apps return NotImplemented but enable the flag anyway. Preserve both
    // errors and inspect the actual tree. A permission/transport failure is not unsupported.
    match status {
        AXError::APIDisabled => Err(Error::Permission(
            "Accessibility access was turned off".into(),
        )),
        AXError::InvalidUIElement => Err(Error::Stale(
            "the app exited during accessibility enablement".into(),
        )),
        _ => Ok(()),
    }
}

/// A conservative signal to wait for accessibility content, not a completeness test.
/// Pixel-read text must not hide an accessibility surface with no children.
fn opaque_surface(nodes: &[Node<Handle>], manual_accepted: bool) -> bool {
    let parents: HashSet<usize> = nodes
        .iter()
        .filter(|node| matches!(node.handle, Handle::Ax(_)))
        .filter_map(|node| node.parent)
        .collect();
    let empty_surface = nodes.iter().enumerate().any(|(i, node)| {
        matches!(node.handle, Handle::Ax(_))
            && (node.role == Role::WebArea
                || (!manual_accepted
                    && node.role == Role::ScrollArea
                    && node.states.has(States::FOCUSED)))
            && node
                .frame
                .is_some_and(|frame| frame.w * frame.h >= 200.0 * 100.0)
            && !node.states.has(States::HIDDEN)
            && !node.states.has(States::OFFSCREEN)
            && !parents.contains(&i)
    });
    empty_surface
        || !nodes.iter().any(|node| {
            matches!(node.handle, Handle::Ax(_)) && !matches!(node.role, Role::Window | Role::Other)
        })
}
