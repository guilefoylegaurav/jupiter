// Brings one known window to the front (front), also gives it a full-screen desktop of its own
// where the app allows it (fill), or takes it out of full screen again (leave). No window contents
// are read and no input is delivered; check only answers whether the window is in front already.
// Usage: raise-window front|fill|leave|check <pid> <windowId>.
// Answers one JSON line.
import AppKit
import ApplicationServices

// The existing Hush helper uses the same macOS window-ID bridge and token lookup.
@_silgen_name("_AXUIElementGetWindow")
func windowID(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError
@_silgen_name("_AXUIElementCreateWithRemoteToken")
func elementFromToken(_ token: CFData) -> Unmanaged<AXUIElement>?

let fullScreenAttribute = "AXFullScreen" as CFString
let fullScreenButtonAttribute = "AXFullScreenButton" as CFString
let frontTimeout: TimeInterval = 3
let fullScreenTimeout: TimeInterval = 4
/// How long a window must hold still before input may rely on where its items are.
let stillFor: TimeInterval = 0.3
let pollInterval: TimeInterval = 0.05
/// Bounds for the token lookup: apps number their elements upwards from zero.
let maxElementID: UInt64 = 0x8000
let tokenTimeout: TimeInterval = 1
let started = Date()
/// Leave ample time for the set, its reply and the animation before the process timeout.
let mutationCutoff: TimeInterval = 30

func attribute(_ element: AXUIElement, _ name: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name, &value) == .success ? value : nil
}

func isWindow(_ element: AXUIElement, _ id: CGWindowID) -> Bool {
    var candidate: CGWindowID = 0
    return windowID(element, &candidate) == .success && candidate == id
}

/// AXWindows leaves out windows on other desktops, so those are looked up by other routes.
func findWindow(_ id: CGWindowID, pid: pid_t, in application: AXUIElement) -> AXUIElement? {
    let listed = attribute(application, kAXWindowsAttribute as CFString) as? [AXUIElement] ?? []
    let main = [kAXMainWindowAttribute, kAXFocusedWindowAttribute]
        .compactMap { attribute(application, $0 as CFString) }
        .filter { CFGetTypeID($0) == AXUIElementGetTypeID() }
        .map { unsafeBitCast($0, to: AXUIElement.self) }
    return (listed + main).first { isWindow($0, id) } ?? findByToken(id, pid: pid)
}

func findByToken(_ id: CGWindowID, pid: pid_t) -> AXUIElement? {
    let deadline = Date().addingTimeInterval(tokenTimeout)
    for elementID in 0..<maxElementID {
        guard Date() < deadline else { return nil }
        var token = Data()
        withUnsafeBytes(of: pid.littleEndian) { token.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(0).littleEndian) { token.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(0x636f_636f).littleEndian) { token.append(contentsOf: $0) }
        withUnsafeBytes(of: elementID.littleEndian) { token.append(contentsOf: $0) }
        guard let element = elementFromToken(token as CFData)?.takeRetainedValue() else { continue }
        // Items inside a window report its ID too, so the role is checked.
        if attribute(element, kAXRoleAttribute as CFString) as? String == kAXWindowRole,
           isWindow(element, id) { return element }
    }
    return nil
}

/// Polls until `ready` holds, or gives up at the timeout.
func wait(_ timeout: TimeInterval, until ready: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while !ready() {
        guard Date() < deadline else { return false }
        RunLoop.current.run(until: Date().addingTimeInterval(pollInterval))
    }
    return true
}

/// Where the window server draws the window now; nil while its desktop is not showing.
func boundsOnScreen(_ id: CGWindowID) -> CGRect? {
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]]
    guard let info = list?.first, info[kCGWindowIsOnscreen as String] as? Bool == true,
          let bounds = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
    return CGRect(dictionaryRepresentation: bounds)
}

/// The desktop switch and the full-screen animation both move the window.
func settle(_ id: CGWindowID, within timeout: TimeInterval) -> Bool {
    var last: CGRect?
    var since = Date()
    return wait(timeout) {
        let now = boundsOnScreen(id)
        if now == nil || now != last { since = Date() }
        last = now
        return Date().timeIntervalSince(since) >= stillFor
    }
}

func isFullScreen(_ window: AXUIElement) -> Bool? {
    attribute(window, fullScreenAttribute) as? Bool
}

func setFullScreen(_ window: AXUIElement, _ on: Bool) -> Bool {
    AXUIElementSetAttributeValue(window, fullScreenAttribute, on as CFBoolean) == .success
        && wait(fullScreenTimeout, until: { isFullScreen(window) == on })
}

func leaveFullScreen(_ window: AXUIElement, _ id: CGWindowID) -> Bool {
    guard let fullScreen = isFullScreen(window) else { return false }
    if !fullScreen { return true }
    let watched = boundsOnScreen(id) != nil
    guard Date().timeIntervalSince(started) < mutationCutoff else { return false }
    guard setFullScreen(window, false) else { return false }
    // Only for the animation's sake; behind another desktop there is nothing to watch.
    if watched { _ = settle(id, within: fullScreenTimeout) }
    return true
}

/// Dialogs, panels and fixed-size windows have no full screen of their own.
func canFillScreen(_ window: AXUIElement) -> Bool {
    var settable: DarwinBoolean = false
    return attribute(window, kAXSubroleAttribute as CFString) as? String == kAXStandardWindowSubrole
        && attribute(window, fullScreenButtonAttribute) != nil
        && AXUIElementIsAttributeSettable(window, fullScreenAttribute, &settable) == .success
        && settable.boolValue
}

/// Some apps refuse one or both of these and still come forward, so only the result counts.
func raise(_ window: AXUIElement) {
    AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
    AXUIElementPerformAction(window, kAXRaiseAction as CFString)
}

/// Nil once the window is in front and holding still, otherwise why it is not.
func bringToFront(_ running: NSRunningApplication, _ window: AXUIElement, _ id: CGWindowID) -> String? {
    raise(window)
    running.activate()
    let isFront = {
        NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier
    }
    guard wait(frontTimeout, until: isFront) else { return "not_active" }
    // Activating stays on this desktop if any window of the app is here. Only an app that is
    // already active follows a raised window to another desktop.
    raise(window)
    return settle(id, within: frontTimeout) ? nil : "not_on_screen"
}

func fillScreen(_ window: AXUIElement, _ id: CGWindowID) -> String {
    if isFullScreen(window) == true { return "already" }
    guard canFillScreen(window) else { return "unavailable" }
    guard Date().timeIntervalSince(started) < mutationCutoff else { return "too_slow" }
    return setFullScreen(window, true) && settle(id, within: fullScreenTimeout) ? "entered" : "failed"
}

/// Whether the window is already in front: its app is active and, on the desktop showing now, it
/// is the app's topmost ordinary window. Changes nothing, so it needs no accessibility access.
func check(pid: pid_t, window id: CGWindowID) -> [String: Any] {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else {
        return ["front": false, "reason": "not_active"]
    }
    // Front to back, and only windows on the desktops showing now. Ordinary windows are layer 0.
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    let top = list.first {
        ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
            && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
    }
    guard let topID = (top?[kCGWindowNumber as String] as? NSNumber)?.uint32Value else {
        return ["front": false, "reason": "not_on_screen"]
    }
    return topID == id ? ["front": true] : ["front": false, "reason": "not_top"]
}

func reply(_ command: String, pid: pid_t, window id: CGWindowID) -> [String: Any] {
    if command == "check" { return check(pid: pid, window: id) }
    guard AXIsProcessTrusted() else { return ["front": false, "reason": "permission"] }
    guard let running = NSRunningApplication(processIdentifier: pid) else {
        return ["front": false, "reason": "app_closed"]
    }
    let application = AXUIElementCreateApplication(pid)
    guard let window = findWindow(id, pid: pid, in: application) else {
        // An inaccessible off-Space window is not a closed window. Nil is not proof either.
        let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]]
        return ["front": false, "reason": list?.isEmpty == true ? "window_closed" : "not_found"]
    }
    if command == "leave" { return ["left": leaveFullScreen(window, id)] }
    if let reason = bringToFront(running, window, id) { return ["front": false, "reason": reason] }
    return ["front": true, "fullScreen": command == "fill" ? fillScreen(window, id) : "not_asked"]
}

let arguments = CommandLine.arguments
guard arguments.count == 4, ["front", "fill", "leave", "check"].contains(arguments[1]),
      let pid = pid_t(arguments[2]), pid > 0,
      let id = CGWindowID(arguments[3]), id > 0 else { exit(2) }
// A timeout on just the application element does not cover the windows and remote tokens.
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1)
do {
    let answer = reply(arguments[1], pid: pid, window: id)
    let data = try JSONSerialization.data(withJSONObject: answer, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
} catch {
    exit(1)
}
