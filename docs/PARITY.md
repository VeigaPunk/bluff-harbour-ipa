# Parity with the released Android app

Reference: the public Android release `v1.0.0` of [VeigaPunk/bluff-harbour-online](https://github.com/VeigaPunk/bluff-harbour-online/releases/tag/v1.0.0) (`bluff-harbour.apk`, sha256 `15303f8e16dffcb2d4b48413f90cedc50bd34036aa236a7f892fe8a8dd10a51d`, versionName 1.0.0, versionCode 2).

## Which tree is ported

The APK is a WebView wrapper (`android/` in the dev repo `VeigaPunk/bluff-harbour`); its Gradle task `bundleWebFiles` packs the git-tracked files under `index.html client.js logic.js style.css music.css src vendor assets-src` as the APK's `assets/`. The downloaded APK's 26 asset files have the same git blob ids as dev-repo commit `1b901d015bb1d1a98a38867411c0e164414fa8e3` ("Tell a guest who went offline so, and keep their seat…", 2026-12-03 13:18 -03:00, the last commit touching those files before the release at 13:22); the parent merge `2d79ec7` differs in `client.js`, and the two later commits change only docs. `tools/sync-web.sh` copies exactly that file set from that commit into `Web/`; `Web/` is byte-identical to the APK's `assets/` (checked file by file against the unzipped download). The Android wrapper ported is `android/app/src/main/` at the same commit.

The source's own checks pass on the synced copy (`tools/check-web.sh`): `node design/tests/harness.mjs` → PASS, `node design/tests/room.mjs` → 145 passed, 0 failed (the same counts the source's `design/verification.md` records for the release).

## How the shell works

| Android (MainActivity / HostBridge / Invite / RoomService) | iOS (`App/Sources`) |
| --- | --- |
| `WebViewAssetLoader` serves `assets/` at `https://appassets.androidplatform.net/` | a loopback HTTP server (Network.framework) serves `BluffHarbour.app/Web/` at `http://127.0.0.1:48211/`. A `WKURLSchemeHandler` custom scheme was rejected: the game's `lobbySupported()` (`src/net.js`) requires an `http:`/`https:` page, so a custom scheme would hide lobbies, and WebKit does not let apps handle `https:`. `127.0.0.1` is a secure context for WebKit (ES modules, WebRTC, clipboard). The port is fixed so the page's saved settings, record and lobby rejoin secret keep the same origin. |
| `addJavascriptInterface(BluffHarbourHost)`: `share`, `version`, `publicUrl` | `WKUserScript` at document start defines the same `window.BluffHarbourHost`; `share` goes through a script message handler to the share sheet; `version()` "1.0.0", `publicUrl()` the public site. |

## Feature by feature

Status: **ported** (same behaviour), **adapted** (same intent, iOS mechanism; how), **deferred** (not in this prototype; why).

| # | Feature of the released APK | Status | iOS |
| --- | --- | --- | --- |
| 1 | Solo table against 1–5 computer players, bidding, Liar!, Spot on, Old Salt advice, round results | ported | Same web code, fully offline (served from the app bundle; nothing fetched from the network). |
| 2 | Table setup (seat count, Ones are wild, Exact call) and How to Play | ported | Same web code. |
| 3 | Record, settings and player name kept across restarts | ported | Persistent `WKWebsiteDataStore.default()` on a fixed origin. |
| 4 | Sound effects, procedural shanty, sound toggle | ported | Web Audio in WKWebView; media plays without a gesture stall (`mediaTypesRequiringUserActionForPlayback = []`, Android `setMediaPlaybackRequiresUserGesture(false)`). |
| 5 | Music player with the two bundled `.ogg` tracks | see note | Same code; WebKit's Ogg Vorbis support decides whether those tracks play (the game hides tracks it cannot play and falls back to its bundled shanty loop). Result recorded under Evidence. |
| 6 | Silent switch / audio focus | adapted | Audio session category `ambient`: game sound obeys the Ring/Silent switch and mixes with the player's own music, the usual choice for an iOS game. Android has no silent switch. |
| 7 | Create lobby, room code, invite link on the public site, Copy | ported | Invite links are `https://veigapunk.github.io/bluff-harbour-online/?room=CODE`, the same links web and Android hand out. |
| 8 | Share invite (Android share sheet, "Join my Bluff Harbour table: …") | adapted | iOS share sheet (`UIActivityViewController`), same text; popover on iPad. |
| 9 | Join lobby by typed code or pasted invite link | ported | Same web code. |
| 10 | Deep link `bluffharbour://join?room=CODE` (cold and warm) | ported | `CFBundleURLTypes` scheme `bluffharbour`; cold launch opens the join screen; a link arriving while a table or lobby is live asks "Join table CODE?" / "This leaves the table you are at now." (Join / Stay) like Android; the same room is ignored. |
| 11 | Public `https://…/bluff-harbour-online/?room=` links open the app (unverified intent filter) | adapted | Universal links need Associated Domains, which a free Apple ID cannot provision, and the site's domain root is not the owner's for `apple-app-site-association` anyway. On iOS such a link opens the web game in Safari, which plays at the same table; to play in the app, tap Join lobby and paste the link or code, or open `bluffharbour://join?room=CODE`. |
| 12 | Malformed invite → toast "That invite link has no valid room code." | adapted | Same text in an alert (iOS has no toast). |
| 13 | Web/Android players at one table | ported | Same PeerJS 1.5.5 build, peer-id prefix `bluff-harbour-v1-`, protocol `v: 1`, public signalling server. Evidence below. |
| 14 | Guest whose device went offline is told so and keeps the seat | ported | Same web code; WKWebView reports `navigator.onLine` from the system (Android needed `ACCESS_NETWORK_STATE`). |
| 15 | Live table kept connected while in another app (foreground service + "Hosting table CODE" notification) | adapted | iOS has no foreground-service equivalent and the background modes that would come close need capabilities a free Apple ID cannot provision. While the page reports a lobby or table (polled every 2 s, as Android does), going to the background starts a background task, which keeps the app running only for iOS's short grace (about 30 s at most). Away longer, a host's table closes for its guests and a guest is played by the advisor until it returns with its saved seat. No notification (Android's was silent and asked no permission; on iOS any notification needs a permission prompt). |
| 16 | Back sends the app to the background, never drops a table | adapted | iOS has no Back button; WebKit's swipe-back navigation is off so an edge swipe never leaves the table. |
| 17 | Full screen, system bars hidden, drawn into the display cutout | adapted | Status bar hidden, home indicator auto-hides, edge gestures deferred; the web view keeps inside the safe area so the notch and home indicator never cover the stage; the bands use the page's own letterbox colour. |
| 18 | Screen kept on | ported | `isIdleTimerDisabled` while the app is active. |
| 19 | Landscape only (`sensorLandscape`), rotation without reload | ported | Landscape left/right on iPhone and iPad (`UIRequiresFullScreen`). |
| 20 | Keyboard-safe name and code fields | ported | The web view ends at the keyboard (`keyboardLayoutGuide`), as Android pads the root by the keyboard height. |
| 21 | Fixed text size (`setTextZoom(100)`), no zoom, no overscroll, no text-selection callouts | ported | `-webkit-text-size-adjust: 100%` injected; zoom and bounce off; link previews off; the page already disables selection and callouts. |
| 22 | Links out of the game open in the browser; scripted navigation elsewhere is dropped | ported | Same rule in `WKNavigationDelegate`: only user-tapped http/https/mailto links leave the app. |
| 23 | Missing bundled file is a 404, never a network request | ported | The loopback server answers 404. |
| 24 | Renderer crash → fresh page | ported | `webViewWebContentProcessDidTerminate` reloads the start page. |
| 25 | No backup of WebView storage (holds lobby rejoin secrets) | ported | `Library/WebKit` excluded from device and iCloud backup. |
| 26 | Launcher icon (ivory die on dark oak) and dark splash | adapted | iOS icon rendered from the same vector paths (`tools/make-icon.sh`); launch screen in the same oak colour. |
| 27 | Themed (monochrome) icon on Android 13+ | adapted | iOS 18 derives tinted and dark icons from the app icon itself. |
| 28 | Links to the Android download page and "Open in the Android app" on the web join screen | ported | Hidden inside the app exactly as in the Android app (`window.BluffHarbourHost` present). |
| 29 | Updates install over the old copy (same signing key) | adapted | Sideloading re-signs with the player's Apple ID; a new IPA installs over the old one through the same sideloading tool. With a free Apple ID the app must be refreshed every 7 days (AltStore/SideStore do it automatically). |
| 30 | `BluffHarbourHost.version()` | ported | Returns "1.0.0". |

Counts: ported 20, adapted 10, deferred 0 (feature 5 is ported code whose result depends on WebKit's codec support; see Evidence).

## Deferred

Nothing user-visible is stubbed. Known limits of this prototype, all from iOS platform rules rather than unfinished work: tables do not survive more than about 30 s in the background (row 15); public https invite links cannot open the app directly (row 11).

## Evidence

Filled from the CI run on the final commit (see the README for the run and artifact names).
