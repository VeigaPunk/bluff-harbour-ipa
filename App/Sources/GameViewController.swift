import LinkPresentation
import UIKit
import WebKit

/// One full-window WKWebView showing the bundled game from the loopback server: the iOS twin of the Android app's
/// MainActivity. Invites open the join screen (asking first while a table or lobby is live), the page's room state is
/// polled so a live table gets iOS's short background grace, and a crashed web content process starts over.
final class GameViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, UIScrollViewDelegate {
    /// Asked every two seconds: "kind code" (for example "host ABC234"), or "" when the page is not in a room.
    private static let roomProbe = "(function(){try{var g=window.__omGame;if(!g)return '';"
        + "var r=g.getRoom();return r.kind==='solo'?'':r.kind+' '+(r.code||'');}catch(e){return '';}})()"
    /// Dark oak (Android oak_ink): behind the page until it paints.
    private static let oak = UIColor(red: 0x1A / 255.0, green: 0x12 / 255.0, blue: 0x10 / 255.0, alpha: 1)
    /// The page's own letterbox colour, so the safe-area bands around the web view blend in.
    private static let letterbox = UIColor(red: 0x0B / 255.0, green: 0x08 / 255.0, blue: 0x07 / 255.0, alpha: 1)
    /// The splash badge: SplashDie (the die in Android's oak_panel circle, tools/make-icon.sh) at its natural size, so
    /// it sits exactly where the launch screen (UILaunchScreen UIImageName) showed it from the first frame.
    private static let splashSize: CGFloat = 120

    private let server = LocalServer(root: Bundle.main.bundleURL.appendingPathComponent("Web", isDirectory: true))
    private let launchArguments = ProcessInfo.processInfo.arguments
    private var webView: WKWebView!

    /// The port of the page currently loaded (or loading), nil before the first load or after a failed one.
    private var loadedPort: UInt16?
    /// Whether the page on `loadedPort` has finished loading (it can answer the page probes).
    private var pageReady = false
    /// The room code the next page load opens with (an invite that arrived before the page could load).
    private var pendingRoom: String?
    private var resetPending = false
    /// Start-page loads that failed in a row; sets the retry back-off, cleared when a page finishes loading.
    private var loadFailures = 0
    /// The "did not load" message while it is up (or queued).
    private var loadFailedAlert: UIAlertController?
    private var diagnosticsScheduled = false
    /// Android 12+ splash (the die in an oak circle on dark oak): covers the web view until the start page has painted.
    private var splash: UIView?
    private var queuedAlerts: [UIAlertController] = []

    /// Bumped whenever the room watch stops or starts, so a step of an earlier watch ends it.
    private var roomWatch = 0
    private var roomWatchRunning = false
    /// The page's last room answer, "host CODE" / "guest CODE", or "" outside a room.
    private var room = ""
    private var inBackground = false
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    /// The web view's bottom edge: the safe area's bottom, raised by the keyboard while one is up.
    private var keyboardConstraint: NSLayoutConstraint!
    /// A software keyboard is at least this tall. Less is the bar iOS keeps reserved under a focused field (a
    /// hardware keyboard's bar, or what stays after the keyboard was closed with the form bar's tick), which must not
    /// shrink the stage.
    private static let minKeyboardHeight: CGFloat = 100

    init(launchURL: URL?) {
        super.init(nibName: nil, bundle: nil)
        if let url = launchURL {
            switch Invite.parse(url) {
            case .room(let code): pendingRoom = code
            case .malformed: queuedAlerts.append(Self.badInviteAlert())
            case .none: break
            }
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not used")
    }

    // MARK: - Lifecycle

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.letterbox
        webView = makeWebView()
        webView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webView)
        // Keyboard-safe like Android's ime padding: the web view ends at the keyboard, so the page shrinks above it and
        // a focused name or room code field stays visible. Driven by the keyboard notifications rather than
        // keyboardLayoutGuide: after the keyboard closes, the guide can stay raised by the form bar's height.
        keyboardConstraint = webView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            keyboardConstraint,
        ])
        for name in [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardWillHideNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardChanged(_:)), name: name, object: nil)
        }
        installSplash()

        if launchArguments.contains("-BHResetData") {
            // Test hook: first-run state (no settings, record or rejoin secret) before the first page load.
            resetPending = true
            let store = WKWebsiteDataStore.default()
            store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) { [weak self] in
                Log.notice("web: website data removed (-BHResetData)")
                guard let self = self else { return }
                self.resetPending = false
                self.loadIfReady()
            }
        }

        server.onReady = { [weak self] port in
            Log.notice("web: server ready on port \(port)")
            self?.loadIfReady()
        }
        server.start()

        updateRoomWatch()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        let alerts = queuedAlerts
        queuedAlerts = []
        for alert in alerts { show(alert) }
    }

    @objc private func keyboardChanged(_ note: Notification) {
        var overlap: CGFloat = 0
        if note.name != UIResponder.keyboardWillHideNotification,
           let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue,
           let window = view.window {
            let frame = view.convert(end, from: window.screen.coordinateSpace)
            overlap = max(0, view.bounds.maxY - frame.minY)
        }
        let inset = overlap < Self.minKeyboardHeight ? 0 : max(0, overlap - view.safeAreaInsets.bottom)
        Log.debug("keyboard: \(note.name.rawValue) overlap \(Int(overlap)) -> inset \(Int(inset))")
        guard keyboardConstraint.constant != -inset else { return }
        keyboardConstraint.constant = -inset
        let duration = (note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
        UIView.animate(withDuration: duration) { self.view.layoutIfNeeded() }
    }

    private func installSplash() {
        let cover = UIView()
        cover.backgroundColor = Self.oak
        cover.isUserInteractionEnabled = false
        cover.isAccessibilityElement = true
        cover.accessibilityLabel = "Bluff Harbour"
        cover.accessibilityIdentifier = "splash"
        let badge = UIImageView(image: UIImage(named: "SplashDie"))
        badge.contentMode = .scaleAspectFit
        for v in [cover, badge] { v.translatesAutoresizingMaskIntoConstraints = false }
        cover.addSubview(badge)
        view.addSubview(cover)
        NSLayoutConstraint.activate([
            cover.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            cover.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            cover.topAnchor.constraint(equalTo: view.topAnchor),
            cover.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            badge.widthAnchor.constraint(equalToConstant: Self.splashSize),
            badge.heightAnchor.constraint(equalToConstant: Self.splashSize),
            badge.centerXAnchor.constraint(equalTo: cover.centerXAnchor),
            badge.centerYAnchor.constraint(equalTo: cover.centerYAnchor),
        ])
        splash = cover
    }

    /// Fades the splash out once, a moment after the first page load finishes so the page's first frame is up.
    /// `-BHHoldSplash` (UI-test hook) keeps it 4 s longer so a screenshot can catch it. The fade is started only when
    /// the wait is over (not as a delayed animation, which drops the alpha at once), so until it starts the splash is
    /// still reported as on screen and a test waiting for it to go sees the page right after.
    private func dismissSplash() {
        guard let cover = splash else { return }
        splash = nil
        let delay: TimeInterval = launchArguments.contains("-BHHoldSplash") ? 4 : 0.15
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            UIView.animate(withDuration: 0.25, animations: {
                cover.alpha = 0
            }, completion: { _ in
                cover.removeFromSuperview()
            })
        }
    }

    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }
    /// Android immersive mode: system bars and gestures only on a deliberate swipe.
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { .all }
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .landscape }

    private func makeWebView() -> WKWebView {
        let content = WKUserContentController()
        for script in HostBridge.scripts() { content.addUserScript(script) }
        content.add(WeakScriptMessageHandler(self), name: HostBridge.messageName)

        let config = WKWebViewConfiguration()
        config.userContentController = content
        // Persistent: settings, the local record and lobby rejoin secrets survive launches (Android DOM storage).
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        // Android setMediaPlaybackRequiresUserGesture(false): music and effects start without a tap.
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        // The same fixed-stage page on iPad as on iPhone (iPad would otherwise ask for desktop pages).
        config.defaultWebpagePreferences.preferredContentMode = .mobile

        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsLinkPreview = false
        web.allowsBackForwardNavigationGestures = false
        web.isOpaque = false
        web.backgroundColor = Self.oak
        web.underPageBackgroundColor = Self.oak
        let scroll = web.scrollView
        scroll.backgroundColor = Self.oak
        scroll.bounces = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.showsVerticalScrollIndicator = false
        scroll.showsHorizontalScrollIndicator = false
        // Android setSupportZoom(false): no pinch or double-tap zoom on the fixed stage.
        scroll.delegate = self
        scroll.pinchGestureRecognizer?.isEnabled = false
        #if DEBUG
        if #available(iOS 16.4, *) {
            web.isInspectable = true
        }
        #endif
        return web
    }

    // MARK: - Loading

    private func startURL(room: String?) -> URL? {
        guard let port = server.port else { return nil }
        var page = "http://127.0.0.1:\(port)/index.html"
        if let room = room { page += "?room=\(room)" }
        return URL(string: page)
    }

    /// Loads the start page once the server is ready (and test data is reset) and the page is not already on its port.
    private func loadIfReady() {
        guard !resetPending, let port = server.port, loadedPort != port else { return }
        load(room: pendingRoom)
    }

    /// Loads the start page, opening `room` when given; waits for the server when it is (re)starting.
    private func load(room: String?) {
        guard !resetPending, let url = startURL(room: room) else {
            pendingRoom = room
            loadedPort = nil
            return
        }
        pendingRoom = nil
        loadedPort = server.port
        pageReady = false
        if launchArguments.contains("-BHFailStart") {
            // UI-test hook: every start-page load fails as when nothing answers on the port.
            Log.notice("web: load \(url.absoluteString) (failing it: -BHFailStart)")
            let error = NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost,
                                userInfo: [NSURLErrorFailingURLErrorKey: url])
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
                self?.startPageFailed(error, page: url)
            }
            return
        }
        Log.notice("web: load \(url.absoluteString)")
        webView.load(URLRequest(url: url))
    }

    private func isAppURL(_ url: URL) -> Bool {
        guard let port = server.port else { return false }
        return url.scheme == "http" && url.host == "127.0.0.1" && url.port == Int(port)
    }

    // MARK: - Scene events (from SceneDelegate)

    func willEnterForeground() {
        inBackground = false
        endBackgroundTask()
        updateRoomWatch()
        server.ensureRunning()
    }

    func didEnterBackground() {
        inBackground = true
        if !room.isEmpty { beginBackgroundTask() }
        updateRoomWatch()
    }

    // MARK: - Invites

    /// A link opened while the app runs (Android onNewIntent): asks the page whether a table or lobby is live first.
    func open(_ url: URL) {
        switch Invite.parse(url) {
        case .none:
            return
        case .malformed:
            show(Self.badInviteAlert())
        case .room(let code):
            guard loadedPort != nil else {
                pendingRoom = code
                loadIfReady()
                return
            }
            // `code` matches [A-Z2-9]{6}, so it is safe inside the script.
            let probe = "(function(){try{var g=window.__omGame;if(!g)return 'idle';var r=g.getRoom();"
                + "if(r.kind!=='solo')return r.code==='\(code)'?'same':'busy';"
                + "var s=g.getState().screen;return s==='table'||s==='result'?'busy':'idle';}catch(e){return 'busy';}})()"
            webView.evaluateJavaScript(probe) { [weak self] result, _ in
                guard let self = self else { return }
                switch result as? String {
                case "same"?:
                    return
                case "idle"?:
                    self.load(room: code)
                case "busy"?:
                    self.confirmSwitch(to: code)
                default:
                    // No answer. A page still loading holds no live table yet: open the room. A loaded page that
                    // cannot answer might hold one: ask.
                    if self.pageReady { self.confirmSwitch(to: code) } else { self.load(room: code) }
                }
            }
        }
    }

    private func confirmSwitch(to code: String) {
        let alert = UIAlertController(title: "Join table \(code)?", message: "This leaves the table you are at now.",
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Stay", style: .cancel))
        alert.addAction(UIAlertAction(title: "Join", style: .default) { [weak self] _ in
            self?.load(room: code)
        })
        show(alert)
    }

    private static func badInviteAlert() -> UIAlertController {
        let alert = UIAlertController(title: nil, message: "That invite link has no valid room code.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        return alert
    }

    /// Presents over whatever is on screen; before the view is in a window the alert waits for viewDidAppear.
    private func show(_ alert: UIAlertController) {
        guard viewIfLoaded?.window != nil else {
            queuedAlerts.append(alert)
            return
        }
        var top: UIViewController = self
        while let next = top.presentedViewController { top = next }
        top.present(alert, animated: true)
    }

    // MARK: - Room watch (Android ROOM_PROBE + RoomService)

    /// Android asks the page every 2 s while the activity lives. Here the watch runs while the app is in front, and in
    /// the background only while a room is live (so the background task ends with the room). It holds the
    /// controller weakly and stops by itself when the controller goes.
    private func updateRoomWatch() {
        let wanted = !inBackground || !room.isEmpty
        guard wanted != roomWatchRunning else { return }
        roomWatchRunning = wanted
        roomWatch += 1
        if wanted { scheduleRoomProbe(roomWatch) }
    }

    private func scheduleRoomProbe(_ watch: Int) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self = self, self.roomWatch == watch else { return }
            self.probeRoom()
            self.scheduleRoomProbe(watch)
        }
    }

    private func probeRoom() {
        guard loadedPort != nil else { return }
        webView.evaluateJavaScript(Self.roomProbe) { [weak self] result, _ in
            self?.roomChanged(Self.validRoom(result as? String ?? ""))
        }
    }

    /// The probe's answer when it is a known room state ("host CODE" / "guest CODE"), else "".
    private static func validRoom(_ state: String) -> String {
        let parts = state.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, parts[0] == "host" || parts[0] == "guest", parts[1].count <= 6,
              parts[1].allSatisfy({ ("A"..."Z").contains($0) || ("2"..."9").contains($0) })
        else { return "" }
        return state
    }

    private func roomChanged(_ state: String) {
        guard state != room else { return }
        room = state
        if room.isEmpty {
            endBackgroundTask()
        } else if inBackground {
            beginBackgroundTask()
        }
        updateRoomWatch()
    }

    /// iOS has no foreground-service equivalent of Android's RoomService: a background task only buys the short grace
    /// iOS gives an app that just left the screen (about 30 s at most, at the system's discretion). It keeps the host's
    /// signalling socket and the WebRTC links up while the player sends the invite and comes straight back.
    private func beginBackgroundTask() {
        guard backgroundTask == .invalid, !room.isEmpty else { return }
        let parts = room.split(separator: " ")
        let name = (parts.first == "host" ? "Hosting table " : "At table ") + (parts.last.map(String.init) ?? "")
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            self?.endBackgroundTask()
        }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    // MARK: - Share (window.BluffHarbourHost.share)

    func didReceive(_ message: WKScriptMessage) {
        guard message.name == HostBridge.messageName, message.frameInfo.isMainFrame,
              let text = message.body as? String, !text.isEmpty
        else { return }
        share(String(text.prefix(HostBridge.maxShareChars)))
    }

    private func share(_ text: String) {
        guard presentedViewController == nil else { return }
        let sheet = UIActivityViewController(activityItems: [InviteShareItem(text)], applicationActivities: nil)
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = webView
            popover.sourceRect = CGRect(x: webView.bounds.midX, y: webView.bounds.midY, width: 0, height: 0)
            popover.permittedArrowDirections = []
        }
        present(sheet, animated: true)
    }

    // MARK: - WKNavigationDelegate

    /// Android shouldOverrideUrlLoading: only the app's own pages load here. A link the player tapped elsewhere opens
    /// outside the app (http, https, mailto); scripted navigation elsewhere is dropped.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            Log.debug("web: policy (no url) -> cancel")
            decisionHandler(.cancel)
            return
        }
        if isAppURL(url) || url.absoluteString == "about:blank" {
            Log.debug("web: policy \(url.absoluteString) -> allow")
            decisionHandler(.allow)
            return
        }
        Log.debug("web: policy \(url.absoluteString) -> cancel (type \(navigationAction.navigationType.rawValue))")
        decisionHandler(.cancel)
        if navigationAction.navigationType == .linkActivated, navigationAction.targetFrame?.isMainFrame ?? true {
            openExternally(url)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        Log.debug("web: provisional navigation started \(webView.url?.absoluteString ?? "-")")
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        Log.debug("web: committed \(webView.url?.absoluteString ?? "-")")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        Log.notice("web: finished \(webView.url?.absoluteString ?? "-")")
        pageReady = true
        loadFailures = 0
        if let alert = loadFailedAlert {
            // The page loaded after all (the server came back): the message is moot.
            loadFailedAlert = nil
            queuedAlerts.removeAll { $0 === alert }
            alert.presentingViewController?.dismiss(animated: true)
        }
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        dismissSplash()
        if launchArguments.contains("-BHDiagnostics"), !diagnosticsScheduled {
            diagnosticsScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                self?.writeDiagnostics()
            }
        }
    }

    /// The start page failed after it had started arriving (for example the connection dropped mid-document).
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        Log.notice("web: navigation failed \(Self.describe(error))")
        startPageFailed(error, page: (error as NSError).userInfo[NSURLErrorFailingURLErrorKey] as? URL ?? webView.url)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        Log.notice("web: provisional navigation failed \(Self.describe(error))")
        startPageFailed(error, page: (error as NSError).userInfo[NSURLErrorFailingURLErrorKey] as? URL)
    }

    /// Start-page failures borne quietly, retrying after 1 s, 2 s and 4 s, before the player is told.
    private static let quietRetries = 3

    /// The start page did not load (for example the server was torn down while the app was suspended): restart the
    /// server if needed and load again, a few times quietly, then with a message and a Retry button.
    private func startPageFailed(_ error: Error, page: URL?) {
        let nsError = error as NSError
        // Only our own page is retried: a cancelled navigation or a link elsewhere must not reload the game.
        guard !(nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled),
              let page = page, page.scheme == "http", page.host == "127.0.0.1", loadedPort != nil
        else { return }
        loadedPort = nil
        pageReady = false
        // Keep an invite the failed load carried.
        if pendingRoom == nil,
           let room = URLComponents(url: page, resolvingAgainstBaseURL: false)?.queryItems?
               .first(where: { $0.name == "room" })?.value,
           case .room(let code) = Invite.normalize(room) {
            pendingRoom = code
        }
        loadFailures += 1
        server.ensureRunning()
        guard loadFailures > Self.quietRetries else {
            let delay = Double(1 << (loadFailures - 1))
            Log.notice("web: start page failed \(loadFailures) time(s); retrying in \(Int(delay)) s")
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.loadIfReady()
            }
            return
        }
        Log.notice("web: start page failed \(loadFailures) times; offering Retry")
        guard loadFailedAlert == nil else { return }
        let alert = UIAlertController(title: nil, message: "The game did not load.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Retry", style: .default) { [weak self] _ in
            guard let self = self else { return }
            self.loadFailedAlert = nil
            Log.notice("web: start page retried by the player")
            self.loadIfReady()
        })
        loadFailedAlert = alert
        show(alert)
    }

    private static func describe(_ error: Error) -> String {
        let nsError = error as NSError
        let url = (nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL)?.absoluteString ?? "-"
        return "\(nsError.domain) \(nsError.code) \"\(nsError.localizedDescription)\" url \(url)"
    }

    /// Android onRenderProcessGone: the web content process died (crash or memory pressure), start over.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        Log.notice("web: web content process terminated; reloading")
        loadedPort = nil
        pageReady = false
        room = ""
        endBackgroundTask()
        updateRoomWatch()
        loadIfReady()
    }

    // MARK: - WKUIDelegate

    /// target=_blank and window.open: no second web view (Android setSupportMultipleWindows(false)). A tapped link to
    /// the app's own pages loads here; anywhere else follows the navigation rule above.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard navigationAction.navigationType == .linkActivated, let url = navigationAction.request.url else { return nil }
        if isAppURL(url) {
            Log.notice("web: load \(url.absoluteString) (from a new-window request)")
            webView.load(navigationAction.request)
        } else {
            openExternally(url)
        }
        return nil
    }

    private func openExternally(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
        UIApplication.shared.open(url, options: [:]) { [weak self] opened in
            guard !opened, let self = self else { return }
            let alert = UIAlertController(title: nil, message: "No app can open this link.", preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default))
            self.show(alert)
        }
    }

    // MARK: - UIScrollViewDelegate

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        nil
    }

    // MARK: - Diagnostics (-BHDiagnostics test hook)

    private static let diagnosticsProbe = """
    const out = {};
    const g = window.__omGame;
    out.origin = location.origin;
    out.protocol = location.protocol;
    out.isSecureContext = window.isSecureContext;
    out.serverPort = serverPort;
    out.moduleLoaded = !!g;
    try { out.screen = g ? g.getState().screen : null; } catch (e) { out.screen = 'error: ' + e; }
    out.rtcPeerConnection = typeof RTCPeerConnection;
    try {
      const pc = new RTCPeerConnection();
      try {
        pc.createDataChannel('x');
        await Promise.race([
          pc.createOffer(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('createOffer timed out')), 5000)),
        ]);
        out.rtcOffer = 'ok';
      } finally { pc.close(); }
    } catch (e) { out.rtcOffer = String(e && e.message ? e.name + ': ' + e.message : e); }
    try { out.lobbyEntryVisible = !document.getElementById('lobby-pair').hidden; } catch (e) { out.lobbyEntryVisible = null; }
    out.hostBridge = typeof window.BluffHarbourHost;
    try { out.inviteBase = window.BluffHarbourHost.publicUrl(); } catch (e) { out.inviteBase = null; }
    try {
      const a = new Audio();
      out.canPlayOgg = a.canPlayType('audio/ogg; codecs="vorbis"');
      out.canPlayMp3 = a.canPlayType('audio/mpeg');
    } catch (e) { out.canPlayOgg = out.canPlayMp3 = 'error: ' + e; }
    out.audioContext = typeof (window.AudioContext || window.webkitAudioContext);
    try {
      localStorage.setItem('bh-diagnostics-probe', '1');
      out.localStorageOk = localStorage.getItem('bh-diagnostics-probe') === '1';
      localStorage.removeItem('bh-diagnostics-probe');
    } catch (e) { out.localStorageOk = false; }
    try { out.selfTests = g ? await g.runSelfTests() : null; } catch (e) { out.selfTests = { error: String(e) }; }
    out.userAgent = navigator.userAgent;
    out.timestamp = new Date().toISOString();
    return JSON.stringify(out, null, 2);
    """

    private func writeDiagnostics() {
        let port = Int(server.port ?? 0)
        Log.notice("web: running the diagnostics probe")
        webView.callAsyncJavaScript(Self.diagnosticsProbe, arguments: ["serverPort": port], in: nil, in: .page) { result in
            let json: String
            switch result {
            case .success(let value):
                json = value as? String ?? "{\"error\": \"probe returned no string\", \"serverPort\": \(port)}"
            case .failure(let error):
                Log.notice("web: diagnostics probe failed: \(error)")
                let text = String(describing: error).replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: "\"", with: "\\\"").replacingOccurrences(of: "\n", with: "\\n")
                json = "{\"error\": \"\(text)\", \"serverPort\": \(port)}"
            }
            var targets = [FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("bh-diagnostics.json")]
            if let path = ProcessInfo.processInfo.environment["BH_DIAGNOSTICS_PATH"], !path.isEmpty {
                targets.append(URL(fileURLWithPath: path))
            }
            for target in targets {
                do {
                    try FileManager.default.createDirectory(at: target.deletingLastPathComponent(),
                                                            withIntermediateDirectories: true)
                    try Data(json.utf8).write(to: target, options: .atomic)
                    Log.notice("web: diagnostics written to \(target.path)")
                } catch {
                    Log.notice("web: diagnostics not written to \(target.path): \(error)")
                }
            }
        }
    }
}

/// The shared invite text, with a share-sheet header titled like Android's chooser ("Invite to the table") and showing
/// the die and the invite link's host instead of a generic text icon. Every activity still receives the plain text.
final class InviteShareItem: NSObject, UIActivityItemSource {
    private let text: String

    init(_ text: String) {
        self.text = text
    }

    func activityViewControllerPlaceholderItem(_ activityViewController: UIActivityViewController) -> Any {
        text
    }

    func activityViewController(_ activityViewController: UIActivityViewController,
                                itemForActivityType activityType: UIActivity.ActivityType?) -> Any? {
        text
    }

    func activityViewControllerLinkMetadata(_ activityViewController: UIActivityViewController) -> LPLinkMetadata? {
        let metadata = LPLinkMetadata()
        metadata.title = "Invite to the table"
        if let range = text.range(of: "https://[^\\s]+", options: .regularExpression), let url = URL(string: String(text[range])) {
            metadata.originalURL = url
            metadata.url = url
        }
        if let die = UIImage(named: "SplashDie") {
            metadata.iconProvider = NSItemProvider(object: die)
        }
        return metadata
    }
}
