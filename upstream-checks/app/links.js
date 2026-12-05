// Links the Android page hands out: the APK download, the app's join scheme, and the
// Chrome intent URL that falls back to this page when the app is not installed.

import { parseRoomCode } from '../src/room.js';

export const APK_URL = 'https://github.com/VeigaPunk/bluff-harbour-online/releases/latest/download/bluff-harbour.apk';
export const PACKAGE = 'io.github.veigapunk.bluffharbour';

// Valid room code from a query string ('?room=...'), else null (missing, malformed, hostile).
export function inviteCode(search) {
  const raw = new URLSearchParams(search).get('room');
  if (raw === null) return null;
  return parseRoomCode(raw).code || null;
}

export const schemeLink = code => 'bluffharbour://join?room=' + code;

// Chrome-family Android browsers get an intent URL; everything else gets the bare scheme.
export function openAppHref(code, ua, fallbackUrl) {
  const agent = String(ua || '');
  if (/Android/i.test(agent) && /Chrome\/\d/i.test(agent) && !/Firefox/i.test(agent)) {
    return 'intent://join?room=' + code + '#Intent;scheme=bluffharbour;package=' + PACKAGE +
      ';S.browser_fallback_url=' + encodeURIComponent(fallbackUrl) + ';end';
  }
  return schemeLink(code);
}
