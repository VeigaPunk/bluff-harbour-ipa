# Parity with the released Android app

Reference: the public Android release `v1.0.0` of [VeigaPunk/bluff-harbour-online](https://github.com/VeigaPunk/bluff-harbour-online/releases/tag/v1.0.0) (`bluff-harbour.apk`, sha256 `15303f8e16dffcb2d4b48413f90cedc50bd34036aa236a7f892fe8a8dd10a51d`, versionName 1.0.0, versionCode 2).

## Which tree is ported

The APK is a WebView wrapper (`android/` in the dev repo `VeigaPunk/bluff-harbour`); its Gradle task `bundleWebFiles` packs the git-tracked files under `index.html client.js logic.js style.css music.css src vendor assets-src` as the APK's `assets/`. The downloaded APK's 26 asset files have the same git blob ids as dev-repo commit `1b901d015bb1d1a98a38867411c0e164414fa8e3` ("Tell a guest who went offline so, and keep their seat…", 2026-12-03 13:18 -03:00, the last commit touching those files before the release at 13:22); the parent merge `2d79ec7` differs in `client.js`, and the two later commits change only docs. `tools/sync-web.sh` copies exactly that file set from that commit into `Web/`; `Web/` is byte-identical to the APK's `assets/` (checked file by file against the unzipped download). The Android wrapper ported is `android/app/src/main/` at the same commit.

The source's own checks pass on the synced copy (`tools/check-web.sh`): `node design/tests/harness.mjs` → PASS, `node design/tests/room.mjs` → 145 passed, 0 failed (the same counts the source's `design/verification.md` records for the release).

## How the shell works

| Android (MainActivity / HostBridge / Invite / RoomService) | iOS (`App/Sources`) |
| --- | --- |
| `WebViewAssetLoader` serves `assets/` at `https://appassets.androidplatform.net/` | a loopback HTTP server (`LocalServer.swift`, plain POSIX sockets) serves `BluffHarbour.app/Web/` at `http://127.0.0.1:48211/` (48212–48219 if that port is taken). A `WKURLSchemeHandler` custom scheme was rejected: the game's `lobbySupported()` (`src/net.js`) requires an `http:`/`https:` page, so a custom scheme would hide lobbies, and WebKit does not let apps handle `https:`. `127.0.0.1` is a secure context for WebKit (ES modules, WebRTC, clipboard). The port is remembered so the page's saved settings, record and lobby rejoin secret keep the same origin. |
| `addJavascriptInterface(BluffHarbourHost)`: `share`, `version`, `publicUrl` | `WKUserScript` at document start defines the same `window.BluffHarbourHost`; `share` goes through a script message handler to the share sheet; `version()` "1.0.0", `publicUrl()` the public site. |

## Feature by feature

Status: **ported** (same behaviour), **adapted** (same intent, iOS mechanism; how), **deferred** (not in this prototype; why).

| # | Feature of the released APK | Status | iOS |
| --- | --- | --- | --- |
| 1 | Solo table against 1–5 computer players, bidding, Liar!, Spot on, Old Salt advice, round results | ported | Same web code, fully offline (served from the app bundle; nothing fetched from the network). |
| 2 | Table setup (seat count, Ones are wild, Exact call) and How to Play | ported | Same web code. |
| 3 | Record, settings and player name kept across restarts | ported | Persistent `WKWebsiteDataStore.default()` on a fixed origin. |
| 4 | Sound effects, procedural shanty, sound toggle | ported | Web Audio in WKWebView; media plays without a gesture stall (`mediaTypesRequiringUserActionForPlayback = []`, Android `setMediaPlaybackRequiresUserGesture(false)`). |
| 5 | Music player with the two bundled `.ogg` tracks | adapted | Same code and files. WebKit plays Ogg Vorbis on current iOS (the iOS 26.5 simulator reports `canPlayType('audio/ogg; codecs="vorbis"')` = `probably` and the player lists the tracks). Older WebKit without Ogg support hides those tracks and the game plays its bundled shanty loop (`.mp3`) instead, as its own fallback does on any browser; which iOS version first plays Ogg was not measured here. |
| 6 | Silent switch / audio focus | adapted | Audio session category `ambient`: game sound obeys the Ring/Silent switch and mixes with the player's own music, the usual choice for an iOS game. Android has no silent switch. |
| 7 | Create lobby, room code, invite link on the public site, Copy | ported | Invite links are `https://veigapunk.github.io/bluff-harbour-online/?room=CODE`, the same links web and Android hand out. |
| 8 | Share invite (Android share sheet, "Join my Bluff Harbour table: …") | adapted | iOS share sheet (`UIActivityViewController`), same text; its header reads "Invite to the table" (Android's chooser title) with the die and the invite link's host; popover on iPad. |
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
| 20 | Keyboard-safe name and code fields | ported | The web view ends at the top of the software keyboard (keyboard notifications), as Android pads the root by the keyboard height, and the page's own layout keeps the focused field in view. The bar iOS reserves for a hardware keyboard (under 100 pt) does not shrink the stage. |
| 21 | Fixed text size (`setTextZoom(100)`), no zoom, no overscroll, no text-selection callouts | ported | `-webkit-text-size-adjust: 100%` injected; zoom and bounce off; link previews off; the page already disables selection and callouts. |
| 22 | Links out of the game open in the browser; scripted navigation elsewhere is dropped | ported | Same rule in `WKNavigationDelegate`: only user-tapped http/https/mailto links leave the app. |
| 23 | Missing bundled file is a 404, never a network request | ported | The loopback server answers 404. |
| 24 | Renderer crash → fresh page | ported | `webViewWebContentProcessDidTerminate` reloads the start page. |
| 25 | No backup of WebView storage (holds lobby rejoin secrets) | ported | `Library/WebKit` excluded from device and iCloud backup. |
| 26 | Launcher icon (ivory die on dark oak) and dark splash | adapted | iOS icon rendered from the same vector paths (`tools/make-icon.sh`). The launch screen is the same oak colour; then, until the game's first page has painted, the app shows Android 12's splash: the die from `ic_launcher_foreground.xml` in an oak-panel circle on dark oak. |
| 27 | Themed (monochrome) icon on Android 13+ | adapted | iOS 18 derives tinted and dark icons from the app icon itself. |
| 28 | Links to the Android download page and "Open in the Android app" on the web join screen | ported | Hidden inside the app exactly as in the Android app (`window.BluffHarbourHost` present). |
| 29 | Updates install over the old copy (same signing key) | adapted | Sideloading re-signs with the player's Apple ID; a new IPA installs over the old one through the same sideloading tool. With a free Apple ID the app must be refreshed every 7 days (AltStore/SideStore do it automatically). |
| 30 | `BluffHarbourHost.version()` | ported | Returns "1.0.0". |

Counts: ported 19, adapted 11, deferred 0.

## Deferred

Nothing user-visible is stubbed. Known limits of this prototype, all from iOS platform rules rather than unfinished work: tables do not survive more than about 30 s in the background (row 15); public https invite links cannot open the app directly (row 11).

## Evidence

The `ios` workflow (`.github/workflows/ios.yml`) runs these on every push; the figures below are from run [47566320357](https://github.com/VeigaPunk/bluff-harbour-ipa/actions/runs/47566320357) (commit `8a01786`, the build released as `v0.1.0-proto`; runner `macos-26`, Xcode 26.6, simulator iPhone 17 on iOS 26.5).

- **Web copy**: every file in `Web/` and `upstream-checks/` has the blob id recorded in `web-source.txt`; `harness.mjs` PASS, `room.mjs` 145 passed.
- **IPA** (`tools/check-ipa.py`, also run locally on the downloaded file): one `Payload/BluffHarbour.app`, bundle id `io.github.veigapunk.bluffharbour`, version 1.0.0 (2), MinimumOSVersion 16.0, iPhone + iPad, landscape only, launch screen, icons, `bluffharbour` URL scheme, ATS limited to local networking, no background modes, arm64 Mach-O built for iOS (not the simulator), ad-hoc signature with no entitlements, no provisioning profile, no extensions, `Web/` identical to `web-source.txt`.
- **In-app diagnostics** (the app's `-BHDiagnostics` probe, evaluated in the page on the simulator): origin `http://127.0.0.1:48211`, `isSecureContext` true, ES module graph loaded (`window.__omGame` present), `RTCPeerConnection` is a function and `createDataChannel` + `createOffer` succeed, the lobby entry is visible (`lobbySupported()` true), `BluffHarbourHost.publicUrl()` is the public site, `localStorage` works, Web Audio present, `canPlayType` Ogg Vorbis `probably` / MP3 `maybe`, and the client's own seven self-tests all pass.
- **Screens** (XCUITest, driven by touch and keyboard like a player): the launch splash; title in both landscape orientations; a solo table mid-round and after a raise; the app's lobby with its room code and public invite link; the iOS share sheet carrying "Join my Bluff Harbour table: https://veigapunk.github.io/bluff-harbour-online/?room=…"; the join-by-code screen; the bad-invite alert. The splash, the second orientation and the share sheet's "Invite to the table" header came after the release build; they are from run [47571044598](https://github.com/VeigaPunk/bluff-harbour-ipa/actions/runs/47571044598) (commit `2565230`, same runner and simulator, 5 UI tests and 8 of 8 interop steps passed).
- **Interop with the released web build** (headless Chrome on the public site through the real PeerJS signalling server, `ci/web-peer.mjs`, 8 of 8 steps): the app hosted a lobby and the browser joined through the invite link and was listed in the app's lobby; the app closed the lobby and the browser was told the host left; the browser hosted and the app joined by typing the code; the app left and the browser dropped it; the app came back through `bluffharbour://join?room=CODE` with its saved seat; no page errors in the browser.

Not checked, because this build host has no Mac and no iPhone: installing the IPA on a device through a sideloading tool; audio as heard, the Ring/Silent switch and whether WebKit keeps the `ambient` category for `<audio>` music; real background behaviour (the ~30 s grace and what iOS does to the loopback socket after a long suspension; the app re-listens on return); mobile networks and restrictive NATs; iOS 16–18 (the simulator ran iOS 26.5 only; the code uses no API newer than iOS 16.0 outside an availability check); iPad; an Android app player and the iOS app at one table (the web player stands in for it: the Android app runs the same web build); the software keyboard on a phone.
