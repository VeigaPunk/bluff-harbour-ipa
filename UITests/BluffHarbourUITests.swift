import XCTest

// Bluff Harbour iOS — UI tests: screenshots of the main screens, and (with BH_E2E_DIR) lobby interop with a browser
// player run by ci/web-peer.mjs on the public web build.
//
// Environment (xcodebuild passes TEST_RUNNER_<NAME> to the runner as <NAME>; simulator processes can write host paths):
//   BH_SHOTS_DIR  host directory for PNG copies of every screenshot (each is also an XCTAttachment kept in the
//                 result bundle). The PNGs are the portrait framebuffer; CI rotates them upright afterwards.
//   BH_E2E_DIR    coordination directory shared with ci/web-peer.mjs (the file protocol is described at the top of
//                 that script). Unset: the browser-interop parts are skipped with XCTSkip; the screenshots of the
//                 title, solo table, lobby and join screens are still taken.
// The tests run in name order (test1 … test6): test4 and test5 follow the browser's phase B started by test3's end;
// test6 needs nothing from the others (it makes the start page fail and photographs the app's Retry message).

private let codePattern = "[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}"
private let appPlayer = "iPhone"
private let webGuest = "WebGuest"
private let webHost = "WebHost"

private struct UITestFailure: LocalizedError, CustomStringConvertible {
    let description: String
    var errorDescription: String? { description }
}

final class BluffHarbourUITests: XCTestCase {
    private var failShots = 0

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    // MARK: - Tests

    @MainActor
    func test1Title() throws {
        // First-run state. (The -BHDiagnostics probe runs in CI's smoke launch before this suite.) -BHHoldSplash keeps
        // the launch splash 4 s past the first paint so it can be photographed.
        let app = launch(reset: true, extraArguments: ["-BHHoldSplash"])
        let splash = app.descendants(matching: .any)["splash"]
        if poll(10, until: { splash.exists }) {
            shot("00-splash")
        } else {
            print("note: the launch splash was already gone; no 00-splash.png")
        }
        try waitForButton(app, "Play", timeout: 60)
        try require("the launch splash to fade out", 15) { !splash.exists }
        settle(1.5)
        shot("01-title")
        // The other landscape (Dynamic Island on the right). The PNG is the portrait framebuffer turned for
        // landscapeLeft, so this one ends up upside down.
        XCUIDevice.shared.orientation = .landscapeRight
        settle(2)
        shot("01b-title-landscape-right")
        XCUIDevice.shared.orientation = .landscapeLeft
    }

    @MainActor
    func test2SoloTable() throws {
        let app = launch(reset: false)
        try waitForButton(app, "Play", timeout: 60).tap()
        // #btn-bid reads "Bid" while no bid stands and "Raise" once one does.
        let bid = app.buttons.matching(NSPredicate(format: "label ==[c] %@ OR label ==[c] %@", "Bid", "Raise")).firstMatch
        try require("the solo table (Bid/Raise button, Liar! button or round HUD)", 45) {
            bid.exists || button(app, "Liar!").exists || staticText(app, containing: "Round").exists
        }
        settle(4) // a bot or two act
        shot("02-solo-table")
        if poll(90, until: { bid.exists && bid.isEnabled && bid.isHittable }) {
            print("tapping \(bid.label)")
            bid.tap()
            settle(1.5)
            shot("03-solo-after-bid")
        } else {
            print("note: the Bid/Raise button never became enabled within 90 s; no 03-solo-after-bid.png")
        }
    }

    @MainActor
    func test3LobbyCreated() throws {
        let e2e = BluffHarbourUITests.dir("BH_E2E_DIR")
        if let e2e = e2e {
            // However this test ends, tell the browser so it moves on to phase B.
            addTeardownBlock { BluffHarbourUITests.write("done", to: e2e, "app-left.txt") }
        }
        let app = launch(reset: true)
        try waitForButton(app, "Create lobby", timeout: 60).tap()
        var code = ""
        try require("a six-character room code (the lobby reached the signalling server)", 90) {
            code = roomCode(app) ?? ""
            return !code.isEmpty
        }
        print("app room \(code)")
        let name = field(app, placeholder: "Your name")
        try require("the lobby name field", 20) { name.exists }
        enter(appPlayer, into: name, app: app, submit: true, typingShot: "04a-lobby-name-keyboard")
        dismissKeyboard(app, tapping: "Your lobby")
        settle(1)
        shot("04-lobby-created")

        if let e2e = e2e {
            BluffHarbourUITests.write(code, to: e2e, "app-room.txt")
            try require("\(webGuest) in the app's lobby (the browser joins through the invite)", 120) {
                shows(app, webGuest)
            }
            _ = poll(30, until: { BluffHarbourUITests.read(e2e, "web-joined.txt") != nil })
            settle(1)
            shot("05-lobby-web-guest")
        }

        let share = button(app, "Share")
        if share.exists && share.isEnabled {
            share.tap()
            if poll(15, until: { shareSheetUp(app) }) {
                settle(1.5)
                shot("06-share-sheet")
                dismissShareSheet(app)
            } else {
                shot("06-share-sheet")
                print("note: no share sheet recognised after tapping Share")
            }
        } else {
            print("note: no enabled Share button in the lobby")
        }

        let close = button(app, "Close lobby")
        try require("the Close lobby button", 20) { close.exists && close.isHittable }
        close.tap()
        try require("the title screen after closing the lobby", 20) { button(app, "Play").exists }
        if let e2e = e2e {
            BluffHarbourUITests.write("closed", to: e2e, "app-left.txt")
        } else {
            throw XCTSkip("BH_E2E_DIR is not set: the browser-guest part was skipped")
        }
    }

    @MainActor
    func test4JoinByCode() throws {
        let e2e = BluffHarbourUITests.dir("BH_E2E_DIR")
        if let e2e = e2e {
            addTeardownBlock { BluffHarbourUITests.write("done", to: e2e, "app-left-b.txt") }
        }
        let app = launch(reset: false)
        try waitForButton(app, "Join lobby", timeout: 60).tap()
        let codeField = field(app, placeholder: "e.g. K7MP2Q")
        try require("the room code field", 20) { codeField.exists }
        dismissKeyboard(app, tapping: "Join the table")
        settle(1)
        shot("07-join-by-code")

        guard let dir = e2e else { throw XCTSkip("BH_E2E_DIR is not set: joining the browser's lobby was skipped") }
        var code = ""
        try require("web-room.txt (the browser's lobby)", 240) {
            code = BluffHarbourUITests.read(dir, "web-room.txt") ?? ""
            return code.range(of: "^\(codePattern)$", options: .regularExpression) != nil
        }
        print("browser room \(code)")
        // Enter in the code field joins at once when the name field is filled (the name is saved by test3),
        // otherwise it moves the focus to the name field.
        enter(code, into: codeField, app: app, submit: true, typingShot: "07a-join-code-keyboard")
        settle(2)
        let name = field(app, placeholder: "Your name")
        let join = button(app, "Join")
        if join.exists && join.isEnabled && name.exists && fieldText(name).isEmpty {
            app.typeText(appPlayer + "\n")
            settle(2)
        }
        if join.exists && join.isEnabled && join.isHittable && !shows(app, webHost) {
            dismissKeyboard(app, tapping: "Join the table")
            if join.exists && join.isHittable { join.tap() }
        }
        try require("\(webHost) in the app's lobby (joined by code)", 90) {
            shows(app, webHost) && button(app, "Leave").exists
        }
        _ = poll(30, until: { BluffHarbourUITests.read(dir, "web-saw-app.txt") != nil })
        dismissKeyboard(app, tapping: "The lobby")
        settle(1)
        shot("08-joined-web-host")
        let leave = button(app, "Leave")
        try require("the Leave button", 20) { leave.exists && leave.isHittable }
        leave.tap()
        try require("the title screen after leaving", 20) { button(app, "Play").exists }
        BluffHarbourUITests.write("left", to: dir, "app-left-b.txt")
    }

    @MainActor
    func test5DeepLink() throws {
        guard let dir = BluffHarbourUITests.dir("BH_E2E_DIR") else {
            throw XCTSkip("BH_E2E_DIR is not set: the deep-link join needs the browser's lobby")
        }
        addTeardownBlock { BluffHarbourUITests.write("done", to: dir, "app-done.txt") }
        guard #available(iOS 16.4, *) else { throw XCTSkip("XCUIApplication.open(_:) needs iOS 16.4") }
        let code = BluffHarbourUITests.read(dir, "web-room.txt") ?? ""
        guard code.range(of: "^\(codePattern)$", options: .regularExpression) != nil else {
            throw UITestFailure(description: "no browser room in web-room.txt (\(code.debugDescription))")
        }
        let app = launch(reset: false)
        try waitForButton(app, "Play", timeout: 60)
        guard let link = URL(string: "bluffharbour://join?room=\(code)") else {
            throw UITestFailure(description: "bad deep link for \(code)")
        }
        app.open(link)

        // The client rejoins on its own with the saved seat and name, some seconds after its join screen shows (it
        // waits for the signalling server); otherwise accept the join screen (or the app's "Join table?" question,
        // should a lobby still be live). Only a join screen still up after 20 s is answered, and until then only
        // `exists` is asked of its button: any other query on a button that has just gone fails the test.
        var joinTapped = false
        var joinShownSince: Date?
        try require("\(webHost) in the app's lobby after \(link.absoluteString)", 120) {
            let alert = app.alerts.firstMatch
            if alert.exists {
                let accept = alert.buttons.matching(NSPredicate(format: "label ==[c] %@", "Join")).firstMatch
                if accept.exists { accept.tap() }
                return false
            }
            if shows(app, webHost) && button(app, "Leave").exists { return true }
            let join = button(app, "Join")
            guard !joinTapped, join.exists else {
                joinShownSince = nil
                return false
            }
            let since = joinShownSince ?? Date()
            joinShownSince = since
            guard Date().timeIntervalSince(since) >= 20, join.isEnabled, join.isHittable else { return false }
            print("note: the join screen stayed up 20 s; answering it")
            let name = field(app, placeholder: "Your name")
            if name.exists && fieldText(name) != appPlayer {
                enter(appPlayer, into: name, app: app, submit: true)
            } else {
                join.tap()
            }
            joinTapped = true
            return false
        }
        _ = poll(30, until: { BluffHarbourUITests.read(dir, "web-saw-app-2.txt") != nil })
        settle(1)
        shot("09-deeplink-join")

        guard let bad = URL(string: "bluffharbour://join?room=BAD") else { return }
        app.open(bad)
        try require("the malformed-invite message", 30) {
            app.alerts.firstMatch.exists || shows(app, "valid room code") || shows(app, "looks broken")
        }
        settle(1)
        shot("10-bad-invite")
        let alert = app.alerts.firstMatch
        if alert.exists {
            print("bad invite alert: \(alert.label)")
            let ok = alert.buttons.firstMatch
            if ok.exists { ok.tap() }
        }
    }

    @MainActor
    func test6StartPageFails() throws {
        // -BHFailStart (test hook): every start-page load fails, 1 s after it starts, as when nothing answers on the
        // port. The app retries quietly after 1 s, 2 s and 4 s, then says so with a Retry button; Retry tries again.
        let app = launch(reset: false, extraArguments: ["-BHFailStart"])
        let retry = app.alerts.firstMatch.buttons["Retry"]
        try require("the \"did not load\" message with Retry", 40) { retry.exists }
        try require("the message text", 5) { shows(app, "The game did not load.") }
        settle(1)
        shot("11-load-failed")
        retry.tap()
        // The next try fails a second later and brings the message straight back.
        guard poll(5, every: 0.1, until: { !retry.exists }) else {
            throw UITestFailure(description: "the message stayed up after Retry")
        }
        try require("the message again after the retried load failed", 15) { retry.exists }
    }

    // MARK: - App

    @MainActor
    private func launch(reset: Bool, extraArguments: [String] = []) -> XCUIApplication {
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = (reset ? ["-BHResetData"] : []) + extraArguments
        _ = addUIInterruptionMonitor(withDescription: "system permission alert") { alert in
            for label in ["Allow", "Allow While Using App"] {
                let b = alert.buttons[label]
                if b.exists { b.tap(); return true }
            }
            return false
        }
        app.launch()
        XCUIDevice.shared.orientation = .landscapeLeft
        return app
    }

    // MARK: - Queries (web content: labels are the visible text; CSS may upper-case it, so compare case-insensitively)

    @MainActor
    private func button(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
    }

    @MainActor
    private func staticText(_ app: XCUIApplication, containing text: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
    }

    @MainActor
    private func shows(_ app: XCUIApplication, _ text: String) -> Bool {
        staticText(app, containing: text).exists
            || app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch.exists
    }

    @MainActor
    private func field(_ app: XCUIApplication, placeholder: String) -> XCUIElement {
        app.textFields.matching(NSPredicate(format: "placeholderValue == %@ OR label == %@", placeholder, placeholder)).firstMatch
    }

    @MainActor
    private func fieldText(_ field: XCUIElement) -> String {
        let value = (field.value as? String) ?? ""
        return value == (field.placeholderValue ?? "") ? "" : value
    }

    /// The lobby's room code: the six-character text of #lobby-code, else the ?room= of the invite link field.
    @MainActor
    private func roomCode(_ app: XCUIApplication) -> String? {
        let codes = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", codePattern))
        if codes.count > 0 { return codes.firstMatch.label }
        for f in app.textFields.allElementsBoundByIndex {
            guard let value = f.value as? String,
                  let r = value.range(of: "room=\(codePattern)", options: .regularExpression) else { continue }
            return String(value[r].dropFirst("room=".count))
        }
        return nil
    }

    @MainActor
    @discardableResult
    private func waitForButton(_ app: XCUIApplication, _ label: String, timeout: TimeInterval) throws -> XCUIElement {
        let b = button(app, label)
        try require("the \(label) button", timeout) { b.exists && b.isEnabled }
        return b
    }

    // MARK: - Typing

    /// Replaces a web text field's text by touch and the keyboard; `submit` ends with Return (the page's Enter).
    /// `typingShot` names a screenshot taken with the text typed and the field still focused (keyboard-safe layout).
    @MainActor
    private func enter(_ text: String, into field: XCUIElement, app: XCUIApplication, submit: Bool, typingShot: String? = nil) {
        let existing = fieldText(field)
        // Tap near the right edge so the caret lands after any existing text.
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        if !poll(5, until: { app.keyboards.count > 0 }) {
            field.tap()
            _ = poll(5, until: { app.keyboards.count > 0 })
        }
        let deletes = String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count)
        app.typeText(deletes + text)
        if let typingShot = typingShot {
            settle(1)
            print("keyboards on screen while typing: \(app.keyboards.count)")
            shot(typingShot)
        }
        if submit { app.typeText("\n") }
    }

    /// Closes the software keyboard: the form bar's Done, else a tap on the screen's heading (blurs the field). The
    /// heading is matched whole so the tap never lands on a button whose text merely contains it.
    @MainActor
    private func dismissKeyboard(_ app: XCUIApplication, tapping heading: String) {
        guard app.keyboards.count > 0 else { return }
        let done = button(app, "Done")
        if done.exists && done.isHittable { done.tap() }
        if poll(3, until: { app.keyboards.count == 0 }) { return }
        let text = app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", heading)).firstMatch
        if text.exists && text.isHittable { text.tap() }
        _ = poll(3, until: { app.keyboards.count == 0 })
    }

    // MARK: - Share sheet

    @MainActor
    private func shareSheetUp(_ app: XCUIApplication) -> Bool {
        app.otherElements["ActivityListView"].exists
            || app.navigationBars["UIActivityContentView"].exists
            || button(app, "Close").exists
    }

    @MainActor
    private func dismissShareSheet(_ app: XCUIApplication) {
        for label in ["Close", "Cancel"] {
            let b = button(app, label)
            if b.exists && b.isHittable { b.tap(); break }
        }
        if poll(5, until: { !shareSheetUp(app) }) { return }
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.03)).tap()
        if poll(5, until: { !shareSheetUp(app) }) { return }
        app.swipeDown()
        _ = poll(5, until: { !shareSheetUp(app) })
    }

    // MARK: - Waiting and screenshots

    @MainActor
    @discardableResult
    private func poll(_ timeout: TimeInterval, every interval: TimeInterval = 0.5, until condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while true {
            if condition() { return true }
            if Date() >= end { return false }
            RunLoop.current.run(until: Date().addingTimeInterval(interval))
        }
    }

    @MainActor
    private func settle(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    /// Waits for `condition`; on timeout takes a FAIL screenshot and throws a failure naming `what`.
    @MainActor
    private func require(_ what: String, _ timeout: TimeInterval, _ condition: () -> Bool) throws {
        if poll(timeout, until: condition) { return }
        failShots += 1
        shot("FAIL-\(testName)-\(failShots)")
        throw UITestFailure(description: "timed out after \(Int(timeout)) s waiting for \(what)")
    }

    /// The method name, e.g. "test3LobbyCreated" from "-[BluffHarbourUITests test3LobbyCreated]".
    private var testName: String {
        let words = name.split(separator: " ")
        return String((words.last ?? Substring(name)).filter { $0.isLetter || $0.isNumber })
    }

    /// Screenshot of the whole screen (share sheets and alerts included): an attachment kept in the result bundle,
    /// and a PNG in BH_SHOTS_DIR.
    @MainActor
    private func shot(_ name: String) {
        let screenshot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        guard let dir = BluffHarbourUITests.dir("BH_SHOTS_DIR") else { return }
        do {
            try screenshot.pngRepresentation.write(to: dir.appendingPathComponent("\(name).png"))
        } catch {
            print("could not write \(name).png: \(error)")
        }
    }

    // MARK: - Host files

    private static func dir(_ key: String) -> URL? {
        guard let path = ProcessInfo.processInfo.environment[key], !path.isEmpty else { return nil }
        let url = URL(fileURLWithPath: path, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private static func write(_ text: String, to dir: URL, _ name: String) {
        do {
            try (text + "\n").write(to: dir.appendingPathComponent(name), atomically: true, encoding: .utf8)
            print("wrote \(name): \(text)")
        } catch {
            print("could not write \(name): \(error)")
        }
    }

    private static func read(_ dir: URL, _ name: String) -> String? {
        guard let text = try? String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8) else { return nil }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
