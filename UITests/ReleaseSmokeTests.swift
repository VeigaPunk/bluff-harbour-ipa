import XCTest

// Bluff Harbour iOS — release smoke test: drives the PUBLISHED IPA (retargeted to the simulator by
// tools/ipa-to-sim.sh and installed under its own bundle id by .github/workflows/ipa-smoke.yml) with no test hooks:
// no -BH… launch arguments, no fixture server, nothing but touches, the keyboard and system URL routing.
//
// Environment (xcodebuild passes TEST_RUNNER_<NAME> to the runner as <NAME>; the workflow also writes them into the
// .xctestrun file):
//   BH_SMOKE_BUNDLE_ID  bundle id the release app was installed under. Unset (as in the ios workflow, which runs the
//                       whole UI test target against the Debug build): every test here is skipped.
//   BH_SHOTS_DIR        host directory for PNG copies of the screenshots (portrait framebuffer; CI rotates them).
//   BH_SMOKE_IPC        host directory shared with ci/sim-openurl.sh, which runs `xcrun simctl openurl` for the deep
//                       links (openurl-<N>.url → openurl-<N>.done), and where each test appends what it saw to
//                       notes.txt (the workflow copies those lines into summary.json).
// The tests run in name order (smoke1 … smoke6); each starts the app itself, so each also runs alone.

private let smokeCodePattern = "[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}"
private let smokeAlphabet = Array("ABCDEFGHJKMNPQRSTUVWXYZ23456789")
private let smokePlayer = "Smoke"
private let publicSite = "veigapunk.github.io/bluff-harbour-online/"

private struct SmokeFailure: LocalizedError, CustomStringConvertible {
    let description: String
    var errorDescription: String? { description }
}

final class ReleaseSmokeTests: XCTestCase {
    private var bundleID = ""
    private var failShots = 0

    override func setUpWithError() throws {
        continueAfterFailure = false
        guard let id = ProcessInfo.processInfo.environment["BH_SMOKE_BUNDLE_ID"], !id.isEmpty else {
            throw XCTSkip("BH_SMOKE_BUNDLE_ID is not set: the release smoke test runs only in the ipa-smoke workflow")
        }
        bundleID = id
    }

    // MARK: - 1. Cold launch

    @MainActor
    func testSmoke1ColdLaunch() throws {
        let app = XCUIApplication(bundleIdentifier: bundleID)
        if app.state != .notRunning {
            app.terminate()
            _ = app.wait(for: .notRunning, timeout: 10)
        }
        launch(app)
        let splash = app.descendants(matching: .any)["splash"]
        if splash.exists {
            shot("smoke-01a-splash")
            note("the launch splash was up when the launch returned")
        } else {
            note("the launch splash was already gone when the launch returned (the workflow's launch burst has it)")
        }
        try waitForButton(app, "Play", timeout: 60)
        for label in ["Create lobby", "Join lobby", "Table setup", "How to Play"] {
            try require("the \(label) button on the title screen", 15) { button(app, label).exists }
        }
        try require("the launch splash to fade out", 15) { !splash.exists }
        settle(1.5)
        shot("smoke-01b-title")
        note("title screen: Play, Create lobby, Join lobby, Table setup, How to Play")
    }

    // MARK: - 2. Solo game

    @MainActor
    func testSmoke2SoloGame() throws {
        let app = XCUIApplication(bundleIdentifier: bundleID)
        launch(app)
        try waitForButton(app, "Play", timeout: 60).tap()
        // #btn-bid reads "Bid" while no bid stands and "Raise" once one does.
        let bid = app.buttons.matching(NSPredicate(format: "label ==[c] %@ OR label ==[c] %@", "Bid", "Raise")).firstMatch
        try require("the solo table (Bid/Raise button, Liar! button or round HUD)", 45) {
            bid.exists || button(app, "Liar!").exists || staticText(app, containing: "dice on the table").exists
        }
        settle(2)
        shot("smoke-02a-solo-table")
        try require("my turn (an enabled Bid/Raise button)", 90) { bid.exists && bid.isEnabled && bid.isHittable }
        let label = bid.label
        bid.tap()
        note("my turn: tapped \(label)")
        settle(1)
        shot("smoke-02b-after-my-bid")
        // The table advances: the turn leaves me (the button disables), then either it comes back round after the
        // computer players bid, or someone calls and the round resolves (Next round / Final tally, a callout).
        var turnLeft = false
        var how = ""
        try require("the table to advance after my bid", 90) {
            if continueButton(app).exists { how = "a player called and the round resolved (\(continueButton(app).label))"; return true }
            if shows(app, "a liar") || shows(app, "spot on") { how = "a player called (callout on the table)"; return true }
            if bid.exists && !bid.isEnabled { turnLeft = true }
            if turnLeft && bid.exists && bid.isEnabled { how = "the computer players bid and the turn came back to me (\(bid.label))"; return true }
            return false
        }
        note("table advanced: \(how)")
        settle(1)
        shot("smoke-02c-table-advanced")
    }

    // MARK: - 3. Create lobby (real signalling server) and the share sheet

    @MainActor
    func testSmoke3CreateLobby() throws {
        let app = XCUIApplication(bundleIdentifier: bundleID)
        launch(app)
        try waitForButton(app, "Create lobby", timeout: 60).tap()
        var code = ""
        try require("a room code, or the game's own lobby failure notice", 90) {
            code = roomCode(app) ?? ""
            return !code.isEmpty || shows(app, "No lobby this time")
        }
        if code.isEmpty {
            settle(1)
            shot("smoke-03a-lobby-failed")
            let text = staticText(app, containing: "matchmaking").exists ? staticText(app, containing: "matchmaking").label : "-"
            note("lobby did not open: the app shows \"No lobby this time\": \(text)")
            throw SmokeFailure(description: "the lobby did not open (the signalling server was not reached): \(text)")
        }
        let link = "\(publicSite)?room=\(code)"
        try require("the public invite link \(link)", 20) { inviteLinkShown(app, link) }
        note("lobby open: room \(code), invite link https://\(link)")
        settle(1)
        shot("smoke-03a-lobby")

        let share = button(app, "Share")
        try require("an enabled Share button", 20) { share.exists && share.isEnabled && share.isHittable }
        share.tap()
        try require("the iOS share sheet", 15) { shareSheetUp(app) }
        // The sheet's contents come from a system view service; on a busy CI simulator its panel can stay blank for
        // more than 10 s after the sheet is up.
        let sheetUp = Date()
        let titled = poll(45) { shows(app, "Invite to the table") }
        let waited = Date().timeIntervalSince(sheetUp)
        settle(1.5)
        shot("smoke-03b-share-sheet")
        if !titled {
            let texts = app.staticTexts.allElementsBoundByIndex.prefix(40).map { $0.label }.filter { !$0.isEmpty }
            print("share sheet static texts: \(texts)")
            note("FAIL: the share sheet stayed without its \"Invite to the table\" header for 45 s")
            throw SmokeFailure(description: "the share sheet's \"Invite to the table\" header was not found within 45 s")
        }
        note("share sheet up, titled \"Invite to the table\" (contents drawn \(String(format: "%.1f", waited)) s after the sheet appeared)")
        dismissShareSheet(app)
        try require("the share sheet to close", 10) { !shareSheetUp(app) }
        settle(1)
        shot("smoke-03c-share-dismissed")

        let close = button(app, "Close lobby")
        try require("the Close lobby button", 20) { close.exists && close.isHittable }
        close.tap()
        try require("the title screen after closing the lobby", 20) { button(app, "Play").exists }
        note("share sheet dismissed, lobby closed, back on the title screen")
    }

    // MARK: - 4. Join lobby with a code no room has

    @MainActor
    func testSmoke4JoinMissingRoom() throws {
        let app = XCUIApplication(bundleIdentifier: bundleID)
        launch(app)
        try waitForButton(app, "Join lobby", timeout: 60).tap()
        let codeField = field(app, placeholder: "e.g. K7MP2Q")
        try require("the room code field", 20) { codeField.exists }
        // Well-formed and random: no lobby holds it.
        let code = String((0..<6).map { _ in smokeAlphabet.randomElement()! })
        enter(code, into: codeField, app: app, submit: false)
        let name = field(app, placeholder: "Your name")
        try require("the name field", 10) { name.exists }
        if fieldText(name).isEmpty {
            enter(smokePlayer, into: name, app: app, submit: false)
        }
        settle(1)
        shot("smoke-04a-join-typed")
        // Return in the name field is the page's Enter: it presses Join.
        app.typeText("\n")
        note("join by code: typed \(code) (no such room) and pressed Return")
        try require("the game's \"Could not join\" notice", 90) { shows(app, "Could not join") }
        let text = ["No table is open", "Could not connect", "Could not reach", "closed before"]
            .first { shows(app, $0) } ?? "(no known failure text)"
        dismissKeyboard(app, tapping: "Could not join")
        settle(1)
        shot("smoke-04b-join-no-room")
        note("join failed with the game's notice \"Could not join\": \(text)…")
        let back = button(app, "Back to title")
        try require("the Back to title button", 10) { back.exists && back.isHittable }
        back.tap()
        try require("the title screen", 20) { button(app, "Play").exists }
    }

    // MARK: - 5. Deep links through the system's URL routing (xcrun simctl openurl)

    @MainActor
    func testSmoke5DeepLinks() throws {
        guard BH.dir("BH_SMOKE_IPC") != nil else { throw XCTSkip("BH_SMOKE_IPC is not set: no simctl openurl helper") }
        let app = XCUIApplication(bundleIdentifier: bundleID)
        launch(app)
        try waitForButton(app, "Play", timeout: 60)

        // Warm: the app is in the background when the link arrives.
        XCUIDevice.shared.press(.home)
        try require("the app to go to the background", 15) { app.state != .runningForeground }
        try openURL("bluffharbour://join?room=ABCDEF")
        try requireForeground(app, "after bluffharbour://join?room=ABCDEF (warm)")
        try require("the join screen for room ABCDEF", 30) { shows(app, "ABCDEF") }
        dismissKeyboard(app, tapping: "Join the table")
        settle(1)
        shot("smoke-05a-deeplink-warm")
        note("warm deep link: the app came forward on the join screen for room ABCDEF")
        let join = button(app, "Join")
        let name = field(app, placeholder: "Your name")
        if name.exists && fieldText(name).isEmpty { enter(smokePlayer, into: name, app: app, submit: false) }
        dismissKeyboard(app, tapping: "Join the table")
        try require("the Join button", 10) { join.exists && join.isEnabled && join.isHittable }
        join.tap()
        try require("the join attempt for ABCDEF to end in the game's notice", 90) { shows(app, "Could not join") }
        settle(1)
        shot("smoke-05b-deeplink-join-attempt")
        note("the deep-link join was tried: \"Could not join\" (no room ABCDEF exists)")
        let back = button(app, "Back to title")
        if back.exists && back.isHittable { back.tap() }
        try require("the title screen", 20) { button(app, "Play").exists }

        // Malformed: the app's own alert.
        try openURL("bluffharbour://join?room=BAD")
        let alert = app.alerts.firstMatch
        try require("the \"no valid room code\" alert", 20) {
            alert.exists && alert.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS[c] %@", "no valid room code")).firstMatch.exists
        }
        settle(1)
        shot("smoke-05c-bad-invite")
        note("malformed deep link: alert \"That invite link has no valid room code.\"")
        let ok = alert.buttons["OK"]
        if ok.exists { ok.tap() }
        try require("the alert to close", 10) { !alert.exists }

        // Cold: the link launches the app.
        app.terminate()
        try require("the app to stop", 15) { app.state == .notRunning }
        try openURL("bluffharbour://join?room=ABCDEF")
        try requireForeground(app, "after bluffharbour://join?room=ABCDEF (cold)")
        try require("the join screen for room ABCDEF after a cold launch", 60) { shows(app, "ABCDEF") }
        dismissKeyboard(app, tapping: "Join the table")
        settle(1.5)
        shot("smoke-05d-deeplink-cold")
        note("cold deep link: the link launched the app on the join screen for room ABCDEF")
    }

    // MARK: - 6. Background and relaunch

    @MainActor
    func testSmoke6BackgroundAndRelaunch() throws {
        let app = XCUIApplication(bundleIdentifier: bundleID)
        launch(app)
        try waitForButton(app, "Play", timeout: 60)
        XCUIDevice.shared.press(.home)
        try require("the app to go to the background", 15) { app.state != .runningForeground }
        let start = Date()
        settle(10)
        note("background: \(String(format: "%.1f", Date().timeIntervalSince(start))) s, state \(app.state.rawValue) (4 = foreground)")
        app.activate()
        try requireForeground(app, "after returning from the background")
        XCUIDevice.shared.orientation = .landscapeLeft
        try waitForButton(app, "Play", timeout: 30)
        try require("the title's other buttons", 10) { button(app, "Join lobby").exists && button(app, "How to Play").exists }
        settle(1)
        shot("smoke-06a-after-background")
        note("back from 10 s in the background: title screen")

        app.terminate()
        try require("the app to stop", 15) { app.state == .notRunning }
        launch(app)
        try waitForButton(app, "Play", timeout: 60)
        try require("the title's other buttons", 10) { button(app, "Join lobby").exists && button(app, "How to Play").exists }
        try require("the launch splash to fade out", 15) { !app.descendants(matching: .any)["splash"].exists }
        settle(1)
        shot("smoke-06b-after-relaunch")
        note("terminated and relaunched: title screen")
    }

    // MARK: - App

    /// Launches (terminating any running copy) with no arguments at all: the release binary has no test hooks.
    @MainActor
    private func launch(_ app: XCUIApplication) {
        XCUIDevice.shared.orientation = .landscapeLeft
        app.launchArguments = []
        _ = addUIInterruptionMonitor(withDescription: "system permission alert") { alert in
            for label in ["Allow", "Allow While Using App"] {
                let b = alert.buttons[label]
                if b.exists { b.tap(); return true }
            }
            return false
        }
        app.launch()
        XCUIDevice.shared.orientation = .landscapeLeft
    }

    /// The app in front. Should the system ask before opening the link in the app, its Open is accepted (and noted).
    @MainActor
    private func requireForeground(_ app: XCUIApplication, _ when: String) throws {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        try require("the app in the foreground \(when)", 30) {
            let open = springboard.buttons["Open"]
            if open.exists {
                note("the system asked before opening the link; tapped Open")
                open.tap()
            }
            return app.state == .runningForeground
        }
        XCUIDevice.shared.orientation = .landscapeLeft
    }

    /// `xcrun simctl openurl` on the host, through ci/sim-openurl.sh.
    @MainActor
    private func openURL(_ url: String) throws {
        guard let dir = BH.dir("BH_SMOKE_IPC") else { throw SmokeFailure(description: "BH_SMOKE_IPC is not set") }
        let base = "openurl-\(Int(Date().timeIntervalSince1970 * 1000))"
        try (url + "\n").write(to: dir.appendingPathComponent(base + ".url"), atomically: true, encoding: .utf8)
        var answer = ""
        try require("simctl openurl \(url) (ci/sim-openurl.sh)", 30) {
            answer = (try? String(contentsOf: dir.appendingPathComponent(base + ".done"), encoding: .utf8)) ?? ""
            return !answer.isEmpty
        }
        let lines = answer.split(separator: "\n", omittingEmptySubsequences: false)
        print("simctl openurl \(url): \(answer.trimmingCharacters(in: .whitespacesAndNewlines))")
        guard lines.first == "0" else {
            throw SmokeFailure(description: "simctl openurl \(url) failed: \(answer)")
        }
    }

    // MARK: - Queries (web content: labels are the visible text; CSS may upper-case it, so compare case-insensitively)

    @MainActor
    private func button(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label ==[c] %@", label)).firstMatch
    }

    @MainActor
    private func continueButton(_ app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH[c] %@ OR label BEGINSWITH[c] %@", "Next round", "Final tally")).firstMatch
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
        let codes = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", smokeCodePattern))
        if codes.count > 0 { return codes.firstMatch.label }
        for f in app.textFields.allElementsBoundByIndex {
            guard let value = f.value as? String,
                  let r = value.range(of: "room=\(smokeCodePattern)", options: .regularExpression) else { continue }
            return String(value[r].dropFirst("room=".count))
        }
        return nil
    }

    @MainActor
    private func inviteLinkShown(_ app: XCUIApplication, _ link: String) -> Bool {
        for f in app.textFields.allElementsBoundByIndex {
            if let value = f.value as? String, value.contains(link) { return true }
        }
        return shows(app, link)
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
    @MainActor
    private func enter(_ text: String, into field: XCUIElement, app: XCUIApplication, submit: Bool) {
        let existing = fieldText(field)
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5)).tap()
        if !poll(5, until: { app.keyboards.count > 0 }) {
            field.tap()
            _ = poll(5, until: { app.keyboards.count > 0 })
        }
        let deletes = String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count)
        app.typeText(deletes + text + (submit ? "\n" : ""))
    }

    /// Closes the software keyboard: the form bar's Done, else a tap on the screen's heading (blurs the field).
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

    // MARK: - Waiting, notes and screenshots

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
        note("FAIL: timed out after \(Int(timeout)) s waiting for \(what)")
        throw SmokeFailure(description: "timed out after \(Int(timeout)) s waiting for \(what)")
    }

    /// The method name, e.g. "testSmoke3CreateLobby" from "-[ReleaseSmokeTests testSmoke3CreateLobby]".
    private var testName: String {
        let words = name.split(separator: " ")
        return String((words.last ?? Substring(name)).filter { $0.isLetter || $0.isNumber })
    }

    /// One line of what this test saw: printed, and appended to BH_SMOKE_IPC/notes.txt as "<test>\t<text>".
    private func note(_ text: String) {
        print("smoke note: \(text)")
        guard let dir = BH.dir("BH_SMOKE_IPC") else { return }
        let url = dir.appendingPathComponent("notes.txt")
        let line = Data("\(testName)\t\(text)\n".utf8)
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(line)
            handle.closeFile()
        } else {
            try? line.write(to: url)
        }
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
        guard let dir = BH.dir("BH_SHOTS_DIR") else { return }
        do {
            try screenshot.pngRepresentation.write(to: dir.appendingPathComponent("\(name).png"))
        } catch {
            print("could not write \(name).png: \(error)")
        }
    }
}

/// Host directories named by the environment.
private enum BH {
    static func dir(_ key: String) -> URL? {
        guard let path = ProcessInfo.processInfo.environment[key], !path.isEmpty else { return nil }
        let url = URL(fileURLWithPath: path, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
}
