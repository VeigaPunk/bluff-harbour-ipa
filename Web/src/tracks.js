// Bluff Harbour soundtrack. `file` lives in assets-src/music/ (the repo fallback); `url` is the hosted
// asset-library URL and is tried first. Keep every `url` a complete string literal: the export bundler
// rewrites only literal URLs. `seconds` is the measured length, used until metadata loads.

// Title-screen theme, looped while the intro scene is on.
export const intro = { id: 'scape-main', title: 'Scape Main', file: 'scape-main.mp3', seconds: 196.6, url: '/motion-api/assets/73b843a7-ee7a-46a8-8f99-3af6adae3e8e/versions/967ceded-d13e-4d16-91a0-a4c9aeba4d07/media' };

// In-game playlist, in the owner's order.
export const tracks = [
  { id: 'harmony', title: 'Harmony', file: 'harmony.mp3', seconds: 219.5, url: '/motion-api/assets/b387dcaf-1bfc-4108-9d4f-f2358507be4a/versions/c15e09b8-d2be-4a0b-b6d7-37183dbf6235/media' },
  { id: 'newbie-melody', title: 'Newbie Melody', file: 'newbie-melody.mp3', seconds: 222.4, url: '/motion-api/assets/90d0ec77-d6bf-4346-a4db-6453b4f6bb8d/versions/ba4d6eb3-4925-48f6-9389-2592f9357596/media' },
  { id: 'autumn-voyage', title: 'Autumn Voyage', file: 'autumn-voyage.mp3', seconds: 137.6, url: '/motion-api/assets/72a60b01-8f83-481b-8336-00b4df2e501f/versions/08b999d6-1d6d-4615-baf5-bca1a92e676a/media' },
  { id: 'stare-away-to-heaven', title: 'Stare Away to Heaven', file: 'stare-away-to-heaven.ogg', seconds: 29.0, url: '/motion-api/assets/676c28bc-e45e-4c7c-9c28-cd16eed81e83/versions/1baa88ce-bbd6-4cfb-a092-4c4d14159304/media' },
  { id: 'chill-ol-fan', title: "Chill Ol' Fan", file: 'chill-ol-fan.ogg', seconds: 30.0, url: '/motion-api/assets/263fdf13-b654-4c98-87db-d2e62054638b/versions/88852101-9383-440b-8899-29f31fd70607/media' },
];
