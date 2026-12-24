// Mouse clicks for the rings in screen recordings.
//
// Polls the button state and the click counters of the login session. That needs no
// permission, unlike an event tap, and NSEvent global monitors deliver nothing here because
// the helper runs a plain run loop without NSApp.run. 60 polls a second take about 0.3% of a core.

import AppKit

@MainActor
enum Clicks {
    private static var timer: Timer?
    private static var buttons: [Button] = []

    /// The counter also catches a tap that is over between two polls, but may move only after
    /// the button is up again. Whichever sees a click first reports it.
    private struct Button {
        let button: CGMouseButton
        let type: CGEventType
        let countAtStart: UInt32
        var isDown: Bool
        var presses = 0
        var reported = 0

        init(_ button: CGMouseButton, _ type: CGEventType) {
            self.button = button
            self.type = type
            countAtStart = CGEventSource.counterForEventType(.combinedSessionState, eventType: type)
            isDown = CGEventSource.buttonState(.combinedSessionState, button: button)
        }

        mutating func clicked() -> Bool {
            let down = CGEventSource.buttonState(.combinedSessionState, button: button)
            if down && !isDown { presses += 1 }
            isDown = down
            let counted = Int(CGEventSource.counterForEventType(.combinedSessionState, eventType: type) &- countAtStart)
            let total = max(presses, counted)
            defer { reported = total }
            return total > reported
        }
    }

    /// clicksStart {windowId?} -> {}; then {"event":"click", x, y, window?} per mouse-down in
    /// global points with a top-left origin, until clicksStop.
    static func start(_ args: Args) -> [String: Any] {
        timer?.invalidate()
        let windowId = args.int("windowId").flatMap { CGWindowID(exactly: $0) }
        buttons = [Button(.left, .leftMouseDown), Button(.right, .rightMouseDown)]
        let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { _ in
            MainActor.assumeIsolated { poll(windowId) }
        }
        RunLoop.main.add(timer, forMode: .default)
        self.timer = timer
        return [:]
    }

    static func stop() -> [String: Any] {
        timer?.invalidate()
        timer = nil
        return [:]
    }

    private static func poll(_ windowId: CGWindowID?) {
        var clicks = 0
        for i in buttons.indices where buttons[i].clicked() { clicks += 1 }
        guard clicks > 0, let point = CGEvent(source: nil)?.location else { return }
        var event: [String: Any] = ["event": "click", "x": Double(point.x), "y": Double(point.y)]
        if let windowId {
            // Skip clicks on other apps in front of the window. Its menus and sheets are
            // windows of their own, so compare the owners.
            let flipped = NSPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).height - point.y)
            let hit = CGWindowID(NSWindow.windowNumber(at: flipped, belowWindowWithWindowNumber: 0))
            guard let window = windowInfo(windowId), window.pid == windowInfo(hit)?.pid else { return }
            event["window"] = ["x": Double(window.bounds.minX), "y": Double(window.bounds.minY),
                               "width": Double(window.bounds.width), "height": Double(window.bounds.height)]
        }
        Output.send(event)
    }

    private static func windowInfo(_ id: CGWindowID) -> (pid: Int, bounds: CGRect)? {
        guard let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first,
              let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
              let dict = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: dict as CFDictionary)
        else { return nil }
        return (pid, bounds)
    }
}
