> [!IMPORTANT]
> **The iOS app now lives at [VeigaPunk/bluff-harbour-ios](https://github.com/VeigaPunk/bluff-harbour-ios).** Version 1.1.0 and every later update are published there: **[download the latest bluff-harbour.ipa](https://github.com/VeigaPunk/bluff-harbour-ios/releases/latest/download/bluff-harbour.ipa)**. It installs over the prototype below. This repository keeps the 1.0.0 prototype as it was.

# bluff-harbour-ipa

iOS port of [Bluff Harbour](https://veigapunk.github.io/bluff-harbour-online/) (liar's dice at a dockside tavern table), a prototype delivered as a sideloadable `bluff-harbour.ipa`. It is the iOS twin of the Android app released as [`v1.0.0`](https://github.com/VeigaPunk/bluff-harbour-online/releases/tag/v1.0.0): a small native shell (Swift, `WKWebView`) around the same bundled web game, playing at the same tables as the website and the Android app.

What is ported, what is adapted to iOS and why: [`docs/PARITY.md`](docs/PARITY.md).

## Get the app: [download bluff-harbour.ipa](https://github.com/VeigaPunk/bluff-harbour-ipa/releases/latest/download/bluff-harbour.ipa)

> [!IMPORTANT]
> **[Download bluff-harbour.ipa](https://github.com/VeigaPunk/bluff-harbour-ipa/releases/latest/download/bluff-harbour.ipa)**.
> Always the latest release; iOS 16.0 or later. [Release notes and checksums](https://github.com/VeigaPunk/bluff-harbour-ipa/releases).

Then load the file with any sideloading tool that takes an `.ipa` (IPA Pal, AltStore Classic, SideStore, Sideloadly):

1. Download `bluff-harbour.ipa` on the phone (Safari saves it to Files › Downloads) or on the computer that runs the tool.
2. In the tool, add the IPA and let it sign and install:
   - **AltStore Classic / SideStore**: open the app on the phone → My Apps → **+** → pick `bluff-harbour.ipa`.
   - **Sideloadly** (Windows/macOS): connect the phone, drag the IPA in, enter the Apple ID, Start.
3. If iOS will not open the app: Settings → General → VPN & Device Management → trust the developer profile, and turn on Settings → Privacy & Security → Developer Mode if asked.

AltStore Classic and SideStore can also install it from a source, without handling the file: Sources → **+** → paste `https://raw.githubusercontent.com/VeigaPunk/bluff-harbour-ipa/main/altstore-source.json`.

The IPA is ad-hoc signed and carries no entitlements, so the tool can sign it with any account; a free Apple ID is enough. With a free Apple ID the signature lasts 7 days; AltStore/SideStore refresh it, with Sideloadly reinstall over the old copy (saved settings and record are kept). The tool may change the bundle identifier (it appends your team id); the app does not depend on it.

Invite links from friends (`https://veigapunk.github.io/bluff-harbour-online/?room=CODE`) open in Safari, where the web game joins the same table. To join in the app instead: **Join lobby** → type the six-character code or paste the whole link; `bluffharbour://join?room=CODE` also opens the app.

## Layout

| Path | What |
| --- | --- |
| `Web/` | The web game, an untouched copy of the files the Android APK bundles. Never edit it. |
| `web-source.txt` | Source repository, commit and git blob id of every copied file. |
| `upstream-checks/` | The source's own Node checks (untouched copies). |
| `App/` | The iOS shell: `Sources/` (Swift), `Info.plist`, `Resources/Assets.xcassets`. All iOS-specific glue lives here. |
| `UITests/` | XCUITest: screenshots of the main screens and lobby interop with a browser player. |
| `ci/web-peer.mjs` | The browser player (Playwright Chromium on the public website) the UI tests share lobbies with. |
| `project.yml` | [XcodeGen](https://github.com/yonaskolb/XcodeGen) spec; `BluffHarbour.xcodeproj` is generated, not committed. |
| `tools/` | `sync-web.sh`, `check-web.sh`, `package-ipa.sh`, `check-ipa.py`, `make-icon.sh`. |
| `.github/workflows/ios.yml` | The build: web checks, device IPA, IPA check, simulator UI tests, diagnostics. |

## Updating the game

```sh
tools/sync-web.sh ../bluff-harbour <commit>   # replaces Web/ and upstream-checks/, rewrites web-source.txt
tools/check-web.sh                            # the source's harness.mjs and room.mjs against Web/ (Node 20+)
```

Then bump `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION` in `project.yml` to the Android versionName / versionCode and push.

## Build

There is no local build on Linux; GitHub Actions builds on a macOS runner (`.github/workflows/ios.yml`): `xcodegen generate`, `xcodebuild` for `iphoneos` with `CODE_SIGNING_ALLOWED=NO`, `tools/package-ipa.sh` (ad-hoc signature, no entitlements), `tools/check-ipa.py`. The same run boots an iPhone simulator, runs the UI tests and uploads the IPA, the screenshots and the in-app diagnostics as artifacts.

On a Mac: `brew install xcodegen && xcodegen generate && open BluffHarbour.xcodeproj`.

Check a downloaded IPA anywhere (Python 3 only):

```sh
python3 tools/check-ipa.py --web-source web-source.txt dist/bluff-harbour.ipa
```

## Third-party

See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
