// App opener. Resolves an installed .app bundle by name and asks NSWorkspace to open it.
// No shell, no `open`, no window reads, no input delivery. Usage: open-app <name> <excludedPid>
import AppKit

/// Bounds the wait for NSWorkspace's completion; after it the request may still be in flight.
let launchTimeout: TimeInterval = 8
let maxNameLength = 80
let maxAmbiguous = 8

struct InstalledApp {
    let name: String
    let bundleId: String
    let url: URL
    let aliases: [String]
}

func installedApps() -> [InstalledApp] {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    let roots = [
        "/Applications", "/Applications/Utilities",
        "/System/Applications", "/System/Applications/Utilities",
        "\(home)/Applications", "\(home)/Applications/Utilities",
    ]
    var seen = Set<String>()
    var apps: [InstalledApp] = []
    for root in roots {
        let urls = (try? FileManager.default.contentsOfDirectory(
            at: URL(fileURLWithPath: root), includingPropertiesForKeys: nil
        )) ?? []
        for url in urls where url.pathExtension == "app" {
            guard let bundle = Bundle(url: url), let bundleId = bundle.bundleIdentifier,
                  seen.insert(bundleId).inserted else { continue }
            let file = url.deletingPathExtension().lastPathComponent
            let info = bundle.infoDictionary ?? [:]
            let aliases = [file, info["CFBundleDisplayName"], info["CFBundleName"]]
                .compactMap { $0 as? String }.filter { !$0.isEmpty }
            apps.append(InstalledApp(name: file, bundleId: bundleId, url: url, aliases: aliases))
        }
    }
    return apps
}

enum Resolution {
    case found(InstalledApp)
    case ambiguous([InstalledApp])
    case notFound
}

func resolve(_ query: String, excluding excludedPID: pid_t) -> Resolution {
    let jupiter = NSRunningApplication(processIdentifier: excludedPID)
    let apps = installedApps().filter {
        $0.bundleId != jupiter?.bundleIdentifier && $0.url.standardized != jupiter?.bundleURL?.standardized
    }
    let exact = apps.filter { $0.aliases.contains { $0.caseInsensitiveCompare(query) == .orderedSame } }
    let matches = exact.isEmpty
        ? apps.filter { $0.aliases.contains { $0.range(of: query, options: .caseInsensitive) != nil } }
        : exact
    if matches.count == 1, let only = matches.first { return .found(only) }
    return matches.isEmpty ? .notFound : .ambiguous(matches)
}

/// Written by NSWorkspace's completion queue before `done` is signalled; read only after.
final class Completion: @unchecked Sendable {
    var app: NSRunningApplication?
    var error: Error?
    let done = DispatchSemaphore(value: 0)
}

func open(_ app: InstalledApp) -> [String: Any] {
    let wasRunning = !NSRunningApplication.runningApplications(withBundleIdentifier: app.bundleId).isEmpty
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    let completion = Completion()
    NSWorkspace.shared.openApplication(at: app.url, configuration: configuration) { running, error in
        completion.app = running
        completion.error = error
        completion.done.signal()
    }
    let deadline = Date().addingTimeInterval(launchTimeout)
    while completion.done.wait(timeout: .now()) == .timedOut {
        guard Date() < deadline else { return ["error": "timeout"] }
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    if let error = completion.error {
        return ["error": "launch_failed", "message": String(error.localizedDescription.prefix(200))]
    }
    guard let running = completion.app, running.processIdentifier > 0 else {
        return ["error": "launch_failed", "message": "macOS returned no process."]
    }
    return ["opened": [
        "name": app.name, "bundleId": app.bundleId,
        "pid": running.processIdentifier, "wasRunning": wasRunning,
    ]]
}

func reply() -> [String: Any] {
    let arguments = CommandLine.arguments
    guard arguments.count == 3, let excludedPID = pid_t(arguments[2]), excludedPID > 0 else {
        return ["error": "invalid"]
    }
    let name = arguments[1].trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, name.count <= maxNameLength, !name.contains("/"), !name.contains("\0") else {
        return ["error": "invalid"]
    }
    switch resolve(name, excluding: excludedPID) {
    case .found(let app):
        return open(app)
    case .ambiguous(let apps):
        return ["ambiguous": apps.prefix(maxAmbiguous).map { ["name": $0.name, "bundleId": $0.bundleId] }]
    case .notFound:
        return ["error": "not_found"]
    }
}

do {
    let data = try JSONSerialization.data(withJSONObject: reply(), options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([10]))
} catch {
    exit(1)
}
