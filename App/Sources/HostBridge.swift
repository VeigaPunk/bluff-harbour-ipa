import WebKit

/// window.BluffHarbourHost and the page glue: the user scripts the app injects at document start (main frame only),
/// mirroring the Android app's HostBridge.java and WebView settings.
@MainActor
enum HostBridge {
    static let messageName = "bluffHarbourHost"
    static let maxShareChars = 4000
    static var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0.0"
    }

    /// share(text) posts to the app; version() and publicUrl() answer synchronously, like Android's
    /// @JavascriptInterface methods. Frozen and non-writable so page code cannot swap it.
    static func scripts() -> [WKUserScript] {
        let bridge = """
        (function () {
          'use strict';
          if (window.BluffHarbourHost) return;
          var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(messageName);
          var version = \(jsString(version)), publicUrl = \(jsString(Invite.publicURL));
          var host = Object.freeze({
            share: function (text) {
              if (text === undefined || text === null || !handler) return;
              text = String(text);
              if (text) handler.postMessage(text.slice(0, \(maxShareChars)));
            },
            version: function () { return version; },
            publicUrl: function () { return publicUrl; }
          });
          Object.defineProperty(window, 'BluffHarbourHost', { value: host, enumerable: true, configurable: false, writable: false });
        })();
        """
        // Android setTextZoom(100): the stage is a fixed 960x540 layout, the system text size must not reflow it.
        // navigator.audioSession (WebKit's Audio Session API, iOS 16.4+): the page's audio as "ambient", matching the
        // app's AVAudioSession category (see AppDelegate). Older iOS has no such object and keeps WebKit's default.
        let glue = """
        (function () {
          function addStyle() {
            var style = document.createElement('style');
            style.textContent = 'html{-webkit-text-size-adjust:100%;text-size-adjust:100%}';
            (document.head || document.documentElement).appendChild(style);
          }
          if (document.documentElement) addStyle();
          else new MutationObserver(function (_, observer) {
            if (!document.documentElement) return;
            observer.disconnect();
            addStyle();
          }).observe(document, { childList: true });
          try { if (navigator.audioSession) navigator.audioSession.type = 'ambient'; } catch (e) {}
        })();
        """
        return [bridge, glue].map {
            WKUserScript(source: $0, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        }
    }

    /// A JavaScript string literal (JSON encoding of a string is valid JavaScript).
    private static func jsString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let array = String(data: data, encoding: .utf8)
        else { return "''" }
        return String(array.dropFirst().dropLast())
    }
}

/// WKUserContentController retains its message handlers; this proxy holds the view controller weakly so the web view
/// configuration does not keep it alive (the retain cycle Android's addJavascriptInterface does not have).
@MainActor
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: GameViewController?

    init(_ target: GameViewController) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.didReceive(message)
    }
}
