// Bluff Harbour soundtrack player: a dock beside the mute button and a drop-down panel.
// createMusicPlayer({ mount, store, onState })
//   -> { unlock, setMuted, setScene, toggle, play, pause, next, prev, isPlaying }.
// Two scenes, each with its own audio element and position: 'intro' loops the title theme,
// 'table' runs the in-game playlist. Styled only by music.css (class prefix `mp-`).
// Nothing plays before the browser allows it: a refused autoplay waits for the first click or key.
import { intro, tracks } from './tracks.js';

// Outside repeat-one mode each piece loops round(DWELL / length) times (at least once) before the
// playlist moves on, so the short pieces (about 30 s) hold the table for about a minute.
const DWELL = 60;
const MODES = ['shuffle', 'playlist', 'one'];
const MODE_LABEL = { shuffle: 'Shuffle', playlist: 'In order', one: 'Repeat one' };
const RESTART_AFTER = 3; // prev restarts the current piece when it has played longer than this
const FADE_MS = 450;     // scene changes crossfade; a deck that never became audible stops at once
const TYPES = { mp3: 'audio/mpeg', ogg: 'audio/ogg; codecs="vorbis"' };
const ICON = {
  play: '<path d="M4 2.5v11l9.5-5.5z"/>',
  pause: '<path d="M3.5 2.5h3.2v11H3.5zM9.3 2.5h3.2v11H9.3z"/>',
  next: '<path d="M2.5 2.5v11L10.5 8zM11 2.5h2.5v11H11z"/>',
  prev: '<path d="M13.5 2.5v11L5.5 8zM2.5 2.5H5v11H2.5z"/>',
  open: '<path d="M2.5 5.5h11L8 12z"/>',
};
const svg = name => `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">${ICON[name]}</svg>`;
const clock = s => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const row = (t, cls, i) => `<li><button type="button" class="mp-item ${cls}"${i == null ? '' : ` data-i="${i}"`}><span class="mp-item-title">${t.title}</span><span class="mp-item-len">${clock(t.seconds)}</span></button></li>`;

export function createMusicPlayer({ mount, store, onState }) {
  const deck = kind => {
    const el = new Audio();
    el.preload = 'auto';
    el.loop = kind === 'intro';
    return { kind, el, loaded: -1, stage: 0, gen: 0, at: 0, gain: 1, timer: 0, audible: false };
  };
  const decks = { intro: deck('intro'), table: deck('table') };
  const canPlayFile = f => { const t = TYPES[f.split('.').pop()]; return !!t && decks.table.el.canPlayType(t) !== ''; };
  const saved = store.get('music', null);
  const byId = id => tracks.findIndex(t => t.id === id);
  const num = (v, d) => (Number.isFinite(v) ? v : d);
  const st = {
    index: Math.max(0, saved ? byId(saved.track) : 0),
    volume: Math.min(1, Math.max(0, num(saved?.volume, 0.6))),
    mode: MODES.includes(saved?.mode) ? saved.mode : 'shuffle',
    on: saved ? !!saved.on : true, // first visit: music on
    t: num(saved?.t, 0),           // table position to resume
    introT: num(saved?.introT, 0), // intro position to resume
  };
  // Tracks this browser cannot decode count as failed from the start.
  const failed = new Set(tracks.flatMap((t, i) => (canPlayFile(t.file) ? [] : [i])));
  let introBad = !canPlayFile(intro.file);
  let scene = 'intro', active = introBad ? 'table' : 'intro';
  let want = false, passes = 0, armed = false, history = [], bag = [], lastSent = '', open = false, hiddenPause = false, seeking = false;

  // ---------- DOM ----------
  mount.classList.add('mp');
  mount.innerHTML = `
<div class="mp-dock">
  <button type="button" class="mp-btn mp-play" aria-label="Play music">${svg('play')}</button>
  <div class="mp-title"><span class="mp-title-text"></span></div>
  <button type="button" class="mp-btn mp-next" aria-label="Next track">${svg('next')}</button>
  <button type="button" class="mp-btn mp-open" aria-label="Show playlist" aria-expanded="false" aria-controls="mp-panel">${svg('open')}</button>
</div>
<div class="mp-panel" id="mp-panel" role="group" aria-label="Music player" hidden>
  <div class="mp-row mp-progress">
    <span class="mp-time mp-elapsed">0:00</span>
    <input type="range" class="mp-seek" min="0" max="1000" step="1" value="0" aria-label="Track position">
    <span class="mp-time mp-total">0:00</span>
  </div>
  <div class="mp-row mp-transport">
    <button type="button" class="mp-btn mp-prev" aria-label="Previous track">${svg('prev')}</button>
    <button type="button" class="mp-btn mp-play mp-big" aria-label="Play music">${svg('play')}</button>
    <button type="button" class="mp-btn mp-next" aria-label="Next track">${svg('next')}</button>
    <button type="button" class="mp-btn mp-mode" aria-label="Playback mode"></button>
  </div>
  <label class="mp-row mp-volume"><span>Volume</span><input type="range" class="mp-vol" min="0" max="100" step="1" aria-label="Music volume"></label>
  <div class="mp-lists">
    <p class="mp-group" id="mp-g-intro">Title screen</p>
    <ul class="mp-list" aria-labelledby="mp-g-intro">${row(intro, 'mp-intro-item')}</ul>
    <p class="mp-group" id="mp-g-table">At the table</p>
    <ul class="mp-list" aria-labelledby="mp-g-table">${tracks.map((t, i) => row(t, 'mp-track', i)).join('')}</ul>
  </div>
  <p class="mp-unavailable" hidden>This browser cannot play the soundtrack.</p>
</div>`;
  const q = s => mount.querySelector(s), qa = s => [...mount.querySelectorAll(s)];
  const panel = q('.mp-panel'), openBtn = q('.mp-open'), titleBox = q('.mp-title'), titleText = q('.mp-title-text');
  const playBtns = qa('.mp-play'), nextBtns = qa('.mp-next'), prevBtn = q('.mp-prev'), modeBtn = q('.mp-mode');
  const seek = q('.mp-seek'), vol = q('.mp-vol'), elapsed = q('.mp-elapsed'), total = q('.mp-total');
  const items = qa('.mp-track'), introItem = q('.mp-intro-item');
  vol.value = Math.round(st.volume * 100);

  // ---------- state ----------
  const D = () => decks[active];
  const other = () => decks[active === 'intro' ? 'table' : 'intro'];
  const listOf = d => (d.kind === 'intro' ? [intro] : tracks);
  const idxOf = d => (d.kind === 'intro' ? 0 : st.index);
  const cur = () => (active === 'intro' ? intro : tracks[st.index]);
  const available = () => failed.size < tracks.length;
  const activeOK = () => (active === 'intro' ? !introBad : available());
  const playing = () => want && activeOK();
  const posOf = d => (d.loaded === idxOf(d) ? d.el.currentTime : d.kind === 'intro' ? st.introT : st.t);
  function save() {
    const r = x => Math.round(x * 10) / 10;
    store.set('music', { track: tracks[st.index].id, volume: st.volume, mode: st.mode, on: st.on, t: r(posOf(decks.table)), introT: r(posOf(decks.intro)) });
  }
  function emit() {
    paint();
    const s = { playing: playing(), available: available(), scene };
    const key = `${s.playing}|${s.available}|${scene}|${active}|${st.index}`;
    if (key === lastSent) return;
    lastSent = key;
    if (onState) onState({ ...s, track: cur().id, title: cur().title });
  }
  const duration = () => { const d = D(); return d.loaded === idxOf(d) && Number.isFinite(d.el.duration) && d.el.duration > 0 ? d.el.duration : cur().seconds; };
  // Measured lengths, not el.duration: Chromium's Ogg duration estimate drifts after seeks near the end.
  const loopsFor = () => Math.max(1, Math.round(DWELL / tracks[st.index].seconds));

  // ---------- decks: loading, fades ----------
  const applyVol = d => { d.el.volume = Math.max(0, Math.min(1, st.volume * d.gain)); };
  function fade(d, to, ms, done) {
    clearInterval(d.timer); d.timer = 0;
    if (ms <= 0 || d.gain === to) { d.gain = to; applyVol(d); if (done) done(); return; }
    const from = d.gain, t0 = performance.now();
    d.timer = setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      d.gain = from + (to - from) * k; applyVol(d);
      if (k >= 1) { clearInterval(d.timer); d.timer = 0; if (done) done(); }
    }, 25);
  }
  // Stop a deck, keeping its position. Only a deck that was actually heard fades out.
  function silence(d) {
    if (d.el.paused) { fade(d, 0, 0); return; }
    if (d.audible) fade(d, 0, FADE_MS, () => d.el.pause());
    else { fade(d, 0, 0); d.el.pause(); }
  }
  function source(d, i, stage) {
    const t = listOf(d)[i];
    return stage === 0 && t.url ? t.url : new URL('../assets-src/music/' + t.file, import.meta.url).href;
  }
  function setSrc(d, url) {
    const g = ++d.gen, at = d.at;
    d.audible = false;
    d.el.src = url;
    if (at > 0) d.el.addEventListener('loadedmetadata', () => { if (g === d.gen && at < d.el.duration - 0.5) d.el.currentTime = at; }, { once: true });
  }
  function load(d, i, at = 0) {
    d.loaded = i; d.at = at;
    d.stage = listOf(d)[i].url ? 0 : 1;
    if (d.kind === 'table') { st.index = i; st.t = 0; passes = 0; } else st.introT = 0;
    setSrc(d, source(d, i, d.stage));
  }
  function playDeck(d) {
    const g = d.gen, p = d.el.play();
    if (p && p.catch) p.catch(err => {
      // Autoplay refusal: wait for the first gesture. Load failures arrive as 'error' events.
      if (g === d.gen && D() === d && err && err.name === 'NotAllowedError') { want = false; arm(); emit(); }
    });
  }

  // ---------- transport ----------
  function start() {
    if (active === 'intro' && introBad) active = 'table';
    if (!activeOK()) { want = false; emit(); return; }
    want = true; st.on = true;
    if (active === 'table' && failed.has(st.index)) { step(1, true); return; }
    const d = D(), o = other();
    if (d.loaded !== idxOf(d)) load(d, idxOf(d), d.kind === 'intro' ? st.introT : st.t);
    const crossing = !o.el.paused && o.audible;
    silence(o);
    if (crossing) { if (d.el.paused) fade(d, 0, 0); fade(d, 1, FADE_MS); } else fade(d, 1, 0);
    playDeck(d);
    mediaMeta(); save(); emit();
  }
  function pauseAll() {
    for (const d of Object.values(decks)) { fade(d, d === D() ? 1 : 0, 0); d.el.pause(); }
  }
  function stop(remember = true) {
    want = false;
    if (remember) st.on = false;
    pauseAll(); save(); emit();
  }
  // Nothing playable is left in the playlist: stop and drop the source so no retry can happen.
  function halt() {
    const d = decks.table;
    want = false; fade(d, 1, 0); d.el.pause(); d.el.removeAttribute('src'); d.el.load(); d.loaded = -1;
    save(); emit();
  }
  function switchTo(kind) {
    if (kind === 'intro' && introBad) kind = 'table';
    if (kind === active) return;
    active = kind;
    if (want) start(); else { mediaMeta(); emit(); }
  }
  function go(i) {
    const d = decks.table;
    if (i === st.index && d.loaded === i && !failed.has(i)) { d.el.currentTime = 0; passes = 0; if (want) start(); else emit(); return; }
    history.push(st.index); if (history.length > 50) history.shift();
    load(d, i);
    if (want) start(); else { save(); emit(); }
  }
  function pickNext(dir) {
    const n = tracks.length;
    if (st.mode === 'shuffle' && dir > 0) {
      bag = bag.filter(i => i !== st.index && !failed.has(i));
      if (!bag.length) {
        bag = tracks.map((_, i) => i).filter(i => i !== st.index && !failed.has(i));
        for (let k = bag.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [bag[k], bag[j]] = [bag[j], bag[k]]; }
      }
      return bag.length ? bag.shift() : failed.has(st.index) ? -1 : st.index;
    }
    for (let k = 1; k <= n; k++) { const i = (st.index + dir * k + n * n) % n; if (!failed.has(i)) return i; }
    return -1;
  }
  // Next/previous always walk the playlist (from the intro they leave it for the playlist).
  // `auto` = skipping a failed track (never recorded in history).
  function step(dir, auto = false) {
    active = 'table';
    if (dir < 0 && st.mode === 'shuffle' && !auto) {
      while (history.length) { const i = history.pop(); if (!failed.has(i)) { load(decks.table, i); if (want) start(); else { save(); emit(); } return; } }
    }
    const i = pickNext(dir);
    if (i < 0) { halt(); return; }
    if (auto) { load(decks.table, i); if (want) start(); else { save(); emit(); } } else go(i);
  }
  function prev() {
    const d = decks.table;
    if (active === 'table' && d.loaded === st.index && d.el.currentTime > RESTART_AFTER) { d.el.currentTime = 0; passes = 0; paintTime(); return; }
    step(-1);
  }
  // A refused autoplay retries once on the first click or key anywhere. The retry runs after the
  // event's own handlers, so a click that also starts a table goes straight to the playlist.
  function arm() {
    if (armed) return;
    armed = true;
    const onGesture = () => {
      removeEventListener('click', onGesture, true); removeEventListener('keydown', onGesture, true);
      armed = false;
      setTimeout(() => { if (!want && st.on) start(); }, 0);
    };
    addEventListener('click', onGesture, true); addEventListener('keydown', onGesture, true);
  }

  for (const d of Object.values(decks)) {
    d.el.volume = st.volume;
    d.el.addEventListener('playing', () => { d.audible = true; });
    d.el.addEventListener('pause', () => { d.audible = false; });
    d.el.addEventListener('play', () => { if (!want || D() !== d) { if (d.timer === 0) d.el.pause(); } });
    d.el.addEventListener('timeupdate', () => { if (D() === d) paintTime(); });
    d.el.addEventListener('durationchange', () => { if (D() === d) paintTime(); });
    d.el.addEventListener('error', () => {
      if (d.loaded < 0 || !d.el.getAttribute('src')) return;
      const i = d.loaded;
      if (d.stage === 0) { // hosted URL failed: try the repo file once
        d.stage = 1; setSrc(d, source(d, i, 1));
        if (want && D() === d) playDeck(d);
        return;
      }
      d.loaded = -1;
      if (d.kind === 'intro') { // no title theme: the intro scene falls back to the playlist
        introBad = true;
        if (active === 'intro') { active = 'table'; if (want) start(); else emit(); } else emit();
        return;
      }
      failed.add(i);
      if (!available()) { halt(); return; }
      if (D() === d) step(1, true); else emit();
    });
  }
  decks.table.el.addEventListener('ended', () => {
    if (D() !== decks.table) return; // ended while fading out
    passes++;
    if (st.mode === 'one' || passes < loopsFor()) { decks.table.el.currentTime = 0; playDeck(decks.table); return; }
    step(1);
  });
  // Persist positions on leave, but only once something was loaded: an untouched visit stays a first visit.
  addEventListener('pagehide', () => { if (decks.intro.loaded >= 0 || decks.table.loaded >= 0) save(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (playing()) { hiddenPause = true; pauseAll(); } }
    else if (hiddenPause) { hiddenPause = false; if (want) start(); }
  });

  // ---------- Media Session ----------
  const ms = typeof navigator !== 'undefined' && navigator.mediaSession;
  function mediaMeta() {
    if (!ms || typeof MediaMetadata === 'undefined') return;
    try { ms.metadata = new MediaMetadata({ title: cur().title, artist: 'Bluff Harbour', album: 'Bluff Harbour OST' }); } catch {}
  }
  if (ms) {
    const on = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
    on('play', () => start());
    on('pause', () => stop());
    on('nexttrack', () => step(1));
    on('previoustrack', () => prev());
  }

  // ---------- painting ----------
  function paintTime() {
    const d = duration(), t = posOf(D());
    elapsed.textContent = clock(t); total.textContent = clock(d);
    if (!seeking) seek.value = d > 0 ? Math.round((t / d) * 1000) : 0;
    seek.style.setProperty('--mp-fill', `${d > 0 ? Math.min(100, (t / d) * 100) : 0}%`);
  }
  function paintTitle() {
    const t = cur().title;
    if (titleText.textContent === t) return;
    titleText.textContent = t; titleBox.title = t;
    measureTitle();
  }
  // Long titles scroll (marquee) in the dock; reduced motion falls back to an ellipsis in music.css.
  function measureTitle() {
    titleBox.classList.remove('mp-marquee');
    const over = titleText.scrollWidth - titleBox.clientWidth;
    if (over > 2) { titleBox.style.setProperty('--mp-shift', `-${over + 6}px`); titleBox.classList.add('mp-marquee'); }
  }
  function mark(b, current, bad, title) {
    b.classList.toggle('mp-current', current);
    if (current) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
    b.classList.toggle('mp-failed', bad);
    b.disabled = bad;
    b.setAttribute('aria-label', `${title}${bad ? ' (unavailable)' : ''}`);
  }
  function paint() {
    const p = playing(), ok = activeOK();
    mount.classList.toggle('mp-playing', p);
    mount.classList.toggle('mp-off', !ok);
    mount.dataset.scene = scene;
    for (const b of playBtns) { b.innerHTML = svg(p ? 'pause' : 'play'); b.setAttribute('aria-label', p ? 'Pause music' : 'Play music'); b.setAttribute('aria-pressed', String(p)); b.disabled = !ok; }
    for (const b of nextBtns) b.disabled = !available();
    prevBtn.disabled = !available();
    modeBtn.textContent = MODE_LABEL[st.mode];
    modeBtn.setAttribute('aria-label', `Playlist mode: ${MODE_LABEL[st.mode]}`);
    q('.mp-unavailable').hidden = available();
    mark(introItem, active === 'intro', introBad, intro.title);
    items.forEach((b, i) => mark(b, active === 'table' && i === st.index, failed.has(i), tracks[i].title));
    paintTitle(); paintTime();
  }
  function setOpen(v) {
    if (v === open) return;
    open = v;
    panel.hidden = !v;
    mount.classList.toggle('mp-open', v);
    openBtn.setAttribute('aria-expanded', String(v));
    openBtn.setAttribute('aria-label', v ? 'Hide playlist' : 'Show playlist');
    if (v) document.addEventListener('pointerdown', outside, true);
    else document.removeEventListener('pointerdown', outside, true);
  }
  function outside(e) { if (!mount.contains(e.target)) setOpen(false); }

  // ---------- input ----------
  for (const b of playBtns) b.addEventListener('click', () => (playing() ? stop() : start()));
  for (const b of nextBtns) b.addEventListener('click', () => step(1));
  prevBtn.addEventListener('click', () => prev());
  modeBtn.addEventListener('click', () => { st.mode = MODES[(MODES.indexOf(st.mode) + 1) % MODES.length]; bag = []; save(); emit(); });
  openBtn.addEventListener('click', () => setOpen(!open));
  titleBox.addEventListener('click', () => setOpen(!open));
  // An explicit choice wins until the next scene change.
  introItem.addEventListener('click', () => { switchTo('intro'); if (!playing()) start(); });
  items.forEach((b, i) => b.addEventListener('click', () => {
    const fromIntro = active !== 'table';
    active = 'table';
    if (i !== st.index) go(i); else if (fromIntro && want) start();
    if (!playing()) start();
  }));
  vol.addEventListener('input', () => { st.volume = vol.value / 100; for (const d of Object.values(decks)) applyVol(d); });
  vol.addEventListener('change', save);
  seek.addEventListener('input', () => { seeking = true; elapsed.textContent = clock((seek.value / 1000) * duration()); });
  seek.addEventListener('change', () => {
    seeking = false;
    const d = D(), len = duration(), t = (seek.value / 1000) * len;
    if (d.loaded === idxOf(d)) d.el.currentTime = Math.min(t, Math.max(0, len - 0.05));
    else if (d.kind === 'intro') st.introT = t; else st.t = t;
    paintTime(); save();
  });
  // Keys stay inside the player: Escape closes the panel; keys a focused control consumes do not reach the game.
  mount.addEventListener('keydown', e => {
    if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); openBtn.focus(); return; }
    const tag = e.target.tagName;
    if ((tag === 'BUTTON' && (e.key === 'Enter' || e.key === ' ')) || (tag === 'INPUT' && /^(Arrow|Page|Home|End)/.test(e.key))) e.stopPropagation();
  });

  paint();
  requestAnimationFrame(measureTitle); // the stylesheet may not have applied at construction
  emit();
  if (st.on) start(); // autoplay attempt; a refusal arms the first-gesture retry

  return {
    unlock() { if (!want && st.on) start(); },
    setMuted(m) { for (const d of Object.values(decks)) d.el.muted = !!m; mount.classList.toggle('mp-muted', !!m); },
    setScene(s) {
      if ((s !== 'intro' && s !== 'table') || s === scene) return;
      scene = s;
      if (active === s) emit(); else switchTo(s);
    },
    toggle() { if (playing()) stop(); else start(); },
    play: start,
    pause() { stop(); },
    next() { step(1); },
    prev,
    isPlaying: playing,
  };
}
