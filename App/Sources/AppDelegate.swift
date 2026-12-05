import AVFoundation
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Decision: .ambient. The game's music and effects respect the silent switch and mix with whatever the player
        // is already listening to, as casual game audio should; it never takes over or ducks other audio.
        do {
            try AVAudioSession.sharedInstance().setCategory(.ambient)
        } catch {
            // WebKit then plays with its default session; the page still runs, but say why it may not mix.
            Log.notice("audio: setCategory(.ambient) failed: \(error)")
        }
        excludeWebStorageFromBackup()
        return true
    }

    /// Android allowBackup="false": WebView storage holds lobby rejoin secrets and a local record that does not restore
    /// consistently on another device, so Library/WebKit (the persistent website data store) stays out of backups.
    private func excludeWebStorageFromBackup() {
        let fileManager = FileManager.default
        guard let library = fileManager.urls(for: .libraryDirectory, in: .userDomainMask).first else { return }
        var webKit = library.appendingPathComponent("WebKit", isDirectory: true)
        try? fileManager.createDirectory(at: webKit, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? webKit.setResourceValues(values)
    }
}
