# Third-party notices

The app bundles the Bluff Harbour web game unchanged in `Web/` (copied by `tools/sync-web.sh` from the commit recorded in `web-source.txt`). It contains these third-party parts; their licence texts ship inside the app at the same paths.

| Part | Path in the app bundle | Licence |
| --- | --- | --- |
| PeerJS 1.5.5 (WebRTC data channels and signalling client) | `Web/vendor/peerjs/` | MIT, `Web/vendor/peerjs/LICENSE` |
| JetBrains Mono NL 2.304, subset (`.woff2`) | `Web/assets-src/fonts/` | SIL Open Font License 1.1, `Web/assets-src/fonts/OFL.txt` |

Lobbies use PeerJS's public signalling server (`0.peerjs.com`), as the web and Android builds do.

Everything else in `Web/` (code, sound effects, the two music tracks in `Web/assets-src/music/`) is the Bluff Harbour author's own, as in the source repository and the Android release. Music tracks named in `Web/src/tracks.js` but not present in `Web/assets-src/music/` are not distributed, in the Android app or here; the game skips them.

The iOS shell in `App/` and the tooling in `tools/`, `ci/` and `UITests/` use only Apple system frameworks; the CI-only browser peer (`ci/web-peer.mjs`) uses Playwright (Apache-2.0), which is not part of the app.
