import UIKit

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    private var game: GameViewController? {
        window?.rootViewController as? GameViewController
    }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.overrideUserInterfaceStyle = .dark
        // Cold launch from an invite (bluffharbour://join?room=CODE): the first page load opens it.
        window.rootViewController = GameViewController(launchURL: connectionOptions.urlContexts.first?.url)
        self.window = window
        window.makeKeyAndVisible()
    }

    /// An invite while the app runs (Android onNewIntent with launchMode singleTask).
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        guard let url = URLContexts.first?.url else { return }
        game?.open(url)
    }

    /// Android FLAG_KEEP_SCREEN_ON: the screen stays on while the game is in front, and only then.
    func sceneDidBecomeActive(_ scene: UIScene) {
        UIApplication.shared.isIdleTimerDisabled = true
    }

    func sceneWillResignActive(_ scene: UIScene) {
        UIApplication.shared.isIdleTimerDisabled = false
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        game?.willEnterForeground()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        game?.didEnterBackground()
    }
}
