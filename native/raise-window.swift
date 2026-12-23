// Brings one known window to the front so the user can watch Kestrel act in it.
// No window contents are read and no input is delivered. Usage: raise-window <pid> <windowId>
import AppKit
import ApplicationServices

// The existing Hush helper uses the same macOS window-ID bridge.
@_silgen_name("_AXUIElementGetWindow")
func windowID(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

let frontTimeout: TimeInterval = 1

func findWindow(_ id: CGWindowID, in application: AXUIElement) -> AXUIElement? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &value) == .success,
          let windows = value as? [AXUIElement] else { return nil }
    return windows.first { window in
        var candidate: CGWindowID = 0
        return windowID(window, &candidate) == .success && candidate == id
    }
}

func raise(pid: pid_t, window id: CGWindowID) -> Bool {
    guard AXIsProcessTrusted(), let running = NSRunningApplication(processIdentifier: pid) else { return false }
    let application = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(application, 1)
    guard let window = findWindow(id, in: application) else { return false }
    let raised = AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success
    running.activate()
    let deadline = Date().addingTimeInterval(frontTimeout)
    while NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
        guard Date() < deadline else { return false }
        RunLoop.current.run(until: Date().addingTimeInterval(0.02))
    }
    return raised
}

let arguments = CommandLine.arguments
guard arguments.count == 3, let pid = pid_t(arguments[1]), pid > 0,
      let id = CGWindowID(arguments[2]), id > 0 else { exit(2) }
exit(raise(pid: pid, window: id) ? 0 : 1)
