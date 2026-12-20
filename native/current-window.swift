// Read-only focus probe. No enumeration, activation, permission prompts, or input delivery.
import AppKit
import ApplicationServices

// The existing Hush helper uses the same macOS window-ID bridge.
@_silgen_name("_AXUIElementGetWindow")
func windowID(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

struct FocusedWindow: Equatable {
    let pid: pid_t
    let window: CGWindowID
    let app: String
    let title: String
}

enum CaptureError: Error {
    case unavailable
    case changed
}

func attribute(_ element: AXUIElement, _ name: CFString) throws -> CFTypeRef {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name, &value) == .success,
          let value else { throw CaptureError.unavailable }
    return value
}

func capture(excluding excludedPID: pid_t) throws -> FocusedWindow {
    guard let active = NSWorkspace.shared.frontmostApplication,
          active.processIdentifier != excludedPID else { throw CaptureError.unavailable }
    let application = AXUIElementCreateApplication(active.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 1)
    let value = try attribute(application, kAXFocusedWindowAttribute as CFString)
    guard CFGetTypeID(value) == AXUIElementGetTypeID() else { throw CaptureError.unavailable }
    let focused = unsafeBitCast(value, to: AXUIElement.self)
    var id: CGWindowID = 0
    guard windowID(focused, &id) == .success, id != 0 else { throw CaptureError.unavailable }
    let title = try attribute(focused, kAXTitleAttribute as CFString)
    guard let title = title as? String else { throw CaptureError.unavailable }
    return FocusedWindow(
        pid: active.processIdentifier, window: id,
        app: active.localizedName ?? "", title: title
    )
}

func reply() -> [String: Any] {
    guard AXIsProcessTrusted() else { return ["error": "permission"] }
    guard CommandLine.arguments.count == 2,
          let excludedPID = pid_t(CommandLine.arguments[1]) else {
        return ["error": "unavailable"]
    }
    do {
        let first = try capture(excluding: excludedPID)
        // Refuse a focus/title transition during capture rather than picking a neighbour.
        guard first == (try capture(excluding: excludedPID)) else { throw CaptureError.changed }
        return ["pid": first.pid, "window": first.window, "app": first.app, "title": first.title]
    } catch {
        return ["error": "unavailable"]
    }
}

do {
    let data = try JSONSerialization.data(withJSONObject: reply(), options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
} catch {
    exit(1)
}
