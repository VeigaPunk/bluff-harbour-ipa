// Bluff Harbour — procedural dockside tavern audio.
// Contract (design/lanes.md): createAudio() -> { unlock, setMuted, isMuted, sfx, music, setIntensity }.
// Every sound is synthesized with Web Audio; four recorded sounds replace their synth once they decode. No globals at import time.
// All public calls are defensive: before unlock(), without an AudioContext, or while muted they
// simply do nothing. Unknown sfx names are ignored.

const DB_SFX = -11;        // sfx bus level (dBFS)
const DB_MUSIC = -19;      // music bus level (dBFS)
const BPM = 100;           // 6/8, counted in two dotted-quarter beats
const BEAT = 60 / BPM;     // 0.6 s dotted quarter
const EIGHTH = BEAT / 3;   // 0.2 s eighth (six per bar)
const BAR = EIGHTH * 6;    // 1.2 s bar
const LOOKAHEAD = 0.15;    // scheduler horizon
const SCHED_MS = 25;       // scheduler wakeup
const TALLY_GAP = 1.2;     // reset the rising tally after this pause

// Frequencies for the notes the score uses (equal temperament, A4 = 440).
const NOTE = {
  D2: 73.416, F2: 87.307, G2: 97.999, A2: 110.0, Bb2: 116.541,
  C3: 130.813, Cs3: 138.591, D3: 146.832, E3: 164.814, F3: 174.614, Fs3: 184.997, G3: 195.998, A3: 220.0,
  Bb3: 233.082, C4: 261.626, Cs4: 277.183, D4: 293.665, E4: 329.628, F4: 349.228,
  Fs4: 369.994, G4: 391.995, A4: 440.0, Bb4: 466.164, C5: 523.251, D5: 587.33,
  E5: 659.255, F5: 698.456, Fs5: 739.989, G5: 783.991, A5: 880.0, C6: 1046.502,
  D6: 1174.659, F6: 1396.913, G6: 1567.982,
};

// Concertina pad voicings, plucked-bass roots.
const CHORDS = { Dm: ['D3', 'F3', 'A3'], C: ['C3', 'E3', 'G3'], A: ['A2', 'Cs3', 'E3'], F: ['F2', 'A2', 'C3'] };
const BASS_ROOT = { Dm: NOTE.D3, C: NOTE.C3, A: NOTE.A2, F: NOTE.F2 };
// Dm–C–Dm–A / Dm–F–C–Dm, twice for the sixteen-bar loop.
const PROGRESSION = ['Dm', 'C', 'Dm', 'A', 'Dm', 'F', 'C', 'Dm', 'Dm', 'C', 'Dm', 'A', 'Dm', 'F', 'C', 'Dm'];

// Sparse original shanty melody, one object per bar; key = eighth within the bar.
const MELODY = [
  { 0: 'D4', 2: 'F4', 3: 'A4', 5: 'D5' },
  { 0: 'C4', 2: 'E4', 4: 'G4' },
  { 0: 'A4', 2: 'F4', 4: 'D4' },
  { 0: 'E4', 1: 'Cs4', 3: 'A3', 5: 'E4' },
  { 0: 'D4', 2: 'F4', 3: 'A4', 5: 'C5' },
  { 0: 'C5', 2: 'A4', 3: 'F4' },
  { 0: 'E4', 2: 'G4', 3: 'C5' },
  { 0: 'A4', 2: 'F4', 3: 'E4', 4: 'D4' },
  { 0: 'D5', 2: 'A4', 3: 'F4', 5: 'D4' },
  { 0: 'E5', 2: 'C5', 4: 'G4' },
  { 0: 'F5', 2: 'D5', 3: 'A4' },
  { 0: 'E4', 2: 'Cs4', 3: 'E4', 5: 'A4' },
  { 0: 'D4', 1: 'F4', 2: 'A4', 4: 'D5' },
  { 0: 'C5', 1: 'A4', 2: 'F4', 4: 'F4' },
  { 0: 'G4', 1: 'E4', 2: 'C5' },
  { 0: 'D4', 2: 'A3', 3: 'F4', 5: 'D4' },
];

// D-minor pentatonic, used for the rising reveal tally.
const PENTATONIC = [NOTE.D5, NOTE.F5, NOTE.G5, NOTE.A5, NOTE.C6, NOTE.D6, NOTE.F6, NOTE.G6];

// Minimum seconds between repeats of each effect.
const SFX_GAP = {
  click: 0.03, pick: 0.035, bid: 0.1, call: 0.18, exact: 0.25, rattle: 0.5,
  lift: 0.35, tally: 0.05, tallyMiss: 0.08, dieLost: 0.2, splash: 0.22,
  out: 0.6, turn: 0.25, tick: 0.22, timeout: 0.8, win: 0.8, lose: 0.8,
};

// ElevenLabs foley, served from the workspace asset library. Complete literal URLs, tried first.
// The same recordings ship in assets-src/audio/ (second source, for a standalone static host);
// the synthesized versions above remain the fallback until one of them decodes.
const RECORDED_URLS = {
  rattle: '/motion-api/assets/cc59bcfa-2fcc-459c-a48d-1e47c263dff4/versions/39598721-1f36-4d09-b86a-888fce642031/media',
  lift: '/motion-api/assets/18b4d245-6a9a-43e6-a894-75ccf77b559f/versions/11e9b3df-3bf9-4965-a877-ffc690ecef2f/media',
  splash: '/motion-api/assets/cb10da2d-591b-4d71-876b-3ddaf02e26a3/versions/82295364-af04-44ce-ab40-a28a87c15ce3/media',
  music: '/motion-api/assets/b4be8bb0-3320-4f46-9cee-155b2710bd20/versions/db96b6e1-ccd6-4e01-bad2-0a41fa0af791/media',
};
const RECORDED_FILES = { rattle: 'rattle.mp3', lift: 'lift.mp3', splash: 'splash.mp3', music: 'shanty-loop.mp3' };
const recordedFile = name => new URL('../assets-src/audio/' + RECORDED_FILES[name], import.meta.url).href;

function dbToGain(db) {
  return Math.pow(10, db / 20);
}

function getAudioContextCtor() {
  const g = typeof globalThis !== 'undefined' ? globalThis : null;
  if (!g) return null;
  return g.AudioContext || g.webkitAudioContext || null;
}

export function createAudio() {
  let ctx = null;
  let master = null;
  let sfxBus = null;
  let musicBus = null;
  let musicGate = null;
  let musicTone = null;
  let padFilter = null;
  let padGain = null;
  let bassFilter = null;
  let bassGain = null;
  let melodyFilter = null;
  let melodyGain = null;
  let shakerGain = null;
  let noiseBuf = null;
  let ambience = null;

  let muted = false;
  let intensity = 0;
  let musicOn = false;
  let musicActive = false;
  let synthActive = false;
  let loopNodes = null;
  let loopPaused = false;
  let recordingsStarted = false;
  const recordings = Object.create(null);
  let timer = null;
  let step = 0;
  let nextStepTime = 0;
  let tallyStep = 0;
  let lastTallyAt = -1e9;
  let visibilityBound = false;
  const lastSfx = Object.create(null);

  // ---------- little helpers ----------
  function pv(amount) {
    const a = amount == null ? 0.05 : amount;
    return 1 + (Math.random() * 2 - 1) * a;
  }

  function docHidden() {
    try {
      return typeof document !== 'undefined' && !!document.hidden;
    } catch (e) {
      return false;
    }
  }

  function resumeContext() {
    try {
      if (!ctx || typeof ctx.resume !== 'function') return;
      if (ctx.state === 'suspended') {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (e) { /* ignore */ }
  }

  function padCutoff() {
    return 420 + intensity * 1800;
  }

  function musicCutoff() {
    return 2600 + intensity * 15400;
  }

  function getNoise() {
    if (!ctx) return null;
    if (noiseBuf) return noiseBuf;
    const len = Math.max(1, Math.floor(ctx.sampleRate * 2));
    noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return noiseBuf;
  }

  // A filtered noise voice: transient / whoosh / scratch / splash material.
  function noiseHit(t, opts, dest) {
    if (!ctx) return;
    const o = opts || {};
    const buf = getNoise();
    if (!buf) return;
    const dur = Math.max(0.008, o.dur == null ? 0.08 : o.dur);
    const gain = Math.max(0.0002, o.gain == null ? 0.12 : o.gain);
    const attack = Math.min(Math.max(0.001, o.attack == null ? 0.002 : o.attack), dur * 0.6);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const f = ctx.createBiquadFilter();
    f.type = o.type || 'bandpass';
    f.Q.value = o.q == null ? 1 : o.q;
    f.frequency.setValueAtTime(Math.max(20, o.freq == null ? 1200 : o.freq), t);
    if (o.freqEnd) f.frequency.exponentialRampToValueAtTime(Math.max(20, o.freqEnd), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(dest || sfxBus);
    const off = Math.random() * Math.max(0, buf.duration - dur - 0.05);
    try {
      src.start(t, off, dur + 0.01);
    } catch (e) {
      try { src.start(t, off); } catch (e2) { /* ignore */ }
    }
  }

  // A tonal voice with a sustain envelope and optional lowpass.
  function tone(t, opts, dest) {
    if (!ctx) return;
    const o = opts || {};
    const dur = Math.max(0.02, o.dur == null ? 0.2 : o.dur);
    const gain = Math.max(0.0002, o.gain == null ? 0.15 : o.gain);
    const attack = Math.min(Math.max(0.001, o.attack == null ? 0.006 : o.attack), dur * 0.6);
    const osc = ctx.createOscillator();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(Math.max(12, o.freq == null ? 440 : o.freq), t);
    if (o.freqEnd) osc.frequency.exponentialRampToValueAtTime(Math.max(12, o.freqEnd), t + dur);
    if (o.detune) osc.detune.setValueAtTime(o.detune, t);
    let head = osc;
    if (o.filter) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.Q.value = o.q == null ? 0.7 : o.q;
      f.frequency.setValueAtTime(Math.max(80, o.filter), t);
      head.connect(f);
      head = f;
    }
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    head.connect(g);
    g.connect(dest || sfxBus);
    osc.start(t);
    osc.stop(t + dur + 0.03);
  }

  // A weighted wooden knock: body + overtone + edge transient.
  function knock(t, freq, drop, gain, dur, noiseFreq, noiseGain) {
    const f = freq * pv();
    tone(t, { type: 'sine', freq: f, freqEnd: f * drop, dur: dur, gain: gain, attack: 0.004 });
    tone(t, { type: 'triangle', freq: f * 2.6, freqEnd: f * 1.1, dur: dur * 0.55, gain: gain * 0.25, attack: 0.003 });
    noiseHit(t, { dur: 0.028, freq: (noiseFreq || 900) * pv(), q: 1.2, gain: noiseGain == null ? gain * 0.25 : noiseGain });
  }

  function horn(t, freq, dur, gain) {
    tone(t, { type: 'sawtooth', freq: freq, dur: dur, gain: gain, attack: 0.06, filter: 480, q: 0.9 });
    tone(t, { type: 'triangle', freq: freq * 0.5, dur: dur, gain: gain * 0.6, attack: 0.08 });
  }

  function brass(t, freq, dur, gain) {
    tone(t, { type: 'sawtooth', freq: freq, dur: dur, gain: gain, attack: 0.012, filter: 1800, q: 0.8 });
    tone(t, { type: 'triangle', freq: freq, dur: dur, gain: gain * 0.5, attack: 0.01 });
  }

  // ---------- sound effects ----------
  const SFX = {
    // soft wooden tick
    click(t) {
      noiseHit(t, { dur: 0.035, freq: 2100 * pv(), q: 2.4, gain: 0.22 });
      tone(t, { type: 'sine', freq: 350 * pv(), freqEnd: 240, dur: 0.055, gain: 0.1 });
    },

    // light tap on wood or dice
    pick(t) {
      tone(t, { type: 'triangle', freq: 640 * pv(), freqEnd: 500, dur: 0.085, gain: 0.16, attack: 0.003 });
      noiseHit(t, { dur: 0.02, freq: 3200 * pv(), q: 1.6, gain: 0.06 });
      tone(t, { type: 'sine', freq: 1250 * pv(), dur: 0.03, gain: 0.035 });
    },

    // chalk scratching a number on the slate
    bid(t) {
      const dur = 0.22;
      const buf = getNoise();
      if (!buf) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 3.2;
      f.frequency.setValueAtTime(900 * pv(), t);
      f.frequency.exponentialRampToValueAtTime(2700, t + 0.08);
      f.frequency.exponentialRampToValueAtTime(1500, t + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.3, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(f);
      f.connect(g);
      g.connect(sfxBus);
      src.start(t, Math.random() * 1.6, dur + 0.05);
      noiseHit(t, { dur: 0.18, type: 'highpass', freq: 3800, q: 0.7, gain: 0.05 });
    },

    // deep wooden knock twice plus a low thud
    call(t) {
      knock(t, 155, 0.55, 0.42, 0.19, 900, 0.1);
      knock(t + 0.17, 138, 0.5, 0.36, 0.22, 820, 0.09);
      tone(t + 0.01, { type: 'sine', freq: 72, freqEnd: 46, dur: 0.5, gain: 0.4, attack: 0.012 });
    },

    // bright brass bell then a knock
    exact(t) {
      const bell = 1174.66 * pv(0.01);
      tone(t, { type: 'sine', freq: bell, dur: 1.1, gain: 0.22, attack: 0.004 });
      tone(t, { type: 'sine', freq: bell * 1.5, dur: 0.8, gain: 0.1, attack: 0.004 });
      tone(t, { type: 'sine', freq: bell * 2.0, dur: 0.6, gain: 0.06, attack: 0.004 });
      tone(t, { type: 'sine', freq: bell * 2.67, dur: 0.45, gain: 0.045, attack: 0.004 });
      knock(t + 0.06, 150, 0.5, 0.34, 0.2, 950, 0.08);
    },

    // dice shaken in a leather cup: many tiny filtered clicks over half a second
    rattle(t) {
      noiseHit(t, { dur: 0.5, type: 'lowpass', freq: 520, q: 0.8, gain: 0.1, attack: 0.02 });
      for (let i = 0; i < 18; i++) {
        const tt = t + Math.random() * 0.46;
        noiseHit(tt, {
          dur: 0.015 + Math.random() * 0.02,
          freq: (1500 + Math.random() * 2600) * pv(0.04),
          q: 3,
          gain: 0.06 + Math.random() * 0.09,
        });
      }
      for (let i = 0; i < 3; i++) {
        const tt = t + Math.random() * 0.4;
        tone(tt, { type: 'sine', freq: (180 + Math.random() * 80) * pv(), freqEnd: 120, dur: 0.04, gain: 0.08, attack: 0.002 });
      }
    },

    // cup lifting whoosh
    lift(t) {
      noiseHit(t, { dur: 0.38, type: 'lowpass', freq: 380, freqEnd: 2000, q: 0.9, gain: 0.16, attack: 0.1 });
      noiseHit(t + 0.05, { dur: 0.3, type: 'bandpass', freq: 700, freqEnd: 2400, q: 1.1, gain: 0.08, attack: 0.08 });
      tone(t + 0.22, { type: 'sine', freq: 520 * pv(), freqEnd: 660, dur: 0.12, gain: 0.03 });
    },

    // short rising plink; one pentatonic step higher per reveal tally, reset after a pause
    tally(t) {
      const now = ctx.currentTime;
      if (now - lastTallyAt > TALLY_GAP) tallyStep = 0;
      lastTallyAt = now;
      const f = PENTATONIC[tallyStep % PENTATONIC.length] * pv(0.015);
      tallyStep++;
      tone(t, { type: 'triangle', freq: f, dur: 0.2, gain: 0.26, attack: 0.004, filter: 3200 });
      tone(t, { type: 'sine', freq: f * 2, dur: 0.1, gain: 0.08, attack: 0.003 });
    },

    // a muted thunk for a tally that misses
    tallyMiss(t) {
      tone(t, { type: 'sine', freq: 130 * pv(), freqEnd: 82, dur: 0.14, gain: 0.2, attack: 0.003 });
      noiseHit(t, { dur: 0.05, type: 'lowpass', freq: 420, q: 0.8, gain: 0.07 });
    },

    // one die flicked off the table, falling
    dieLost(t) {
      tone(t, { type: 'triangle', freq: 560 * pv(), freqEnd: 150, dur: 0.5, gain: 0.18, attack: 0.004, filter: 2200 });
      tone(t, { type: 'sine', freq: 280 * pv(), freqEnd: 90, dur: 0.45, gain: 0.1 });
      noiseHit(t, { dur: 0.05, freq: 2400 * pv(), q: 2, gain: 0.05 });
    },

    // the lost die hits the harbour
    splash(t) {
      noiseHit(t, { dur: 0.55, type: 'lowpass', freq: 3200, freqEnd: 300, q: 0.8, gain: 0.3, attack: 0.006 });
      noiseHit(t + 0.02, { dur: 0.3, type: 'bandpass', freq: 900, freqEnd: 500, q: 0.9, gain: 0.12 });
      tone(t + 0.01, { type: 'sine', freq: 190, freqEnd: 70, dur: 0.35, gain: 0.18, attack: 0.006 });
      for (let i = 0; i < 4; i++) {
        const tt = t + 0.18 + Math.random() * 0.35;
        tone(tt, { type: 'sine', freq: (900 + Math.random() * 900) * pv(0.08), freqEnd: 500, dur: 0.05, gain: 0.035 });
      }
    },

    // sad two-note low horn for a seat leaving the table
    out(t) {
      horn(t, NOTE.D3, 0.5, 0.24);
      horn(t + 0.5, NOTE.Bb2, 0.7, 0.22);
    },

    // soft bell ding for a new turn
    turn(t) {
      const f = 880 * pv(0.01);
      tone(t, { type: 'sine', freq: f, dur: 0.7, gain: 0.12, attack: 0.005 });
      tone(t, { type: 'sine', freq: f * 1.5, dur: 0.45, gain: 0.05 });
      tone(t, { type: 'sine', freq: f * 2.02, dur: 0.28, gain: 0.03 });
    },

    // clock tick for the turn clock
    tick(t) {
      noiseHit(t, { dur: 0.022, type: 'highpass', freq: 3200, q: 0.8, gain: 0.05 });
      tone(t, { type: 'sine', freq: 1050 * pv(), freqEnd: 900, dur: 0.02, gain: 0.03, attack: 0.001 });
    },

    // warm buzzer for a timed-out turn
    timeout(t) {
      for (let i = 0; i < 2; i++) {
        const tt = t + i * 0.24;
        tone(tt, { type: 'square', freq: 196 * pv(0.01), dur: 0.16, gain: 0.12, attack: 0.008, filter: 760, q: 0.9 });
        tone(tt, { type: 'triangle', freq: 98, dur: 0.18, gain: 0.12, attack: 0.008 });
      }
      tone(t + 0.48, { type: 'sawtooth', freq: 180, freqEnd: 110, dur: 0.35, gain: 0.1, attack: 0.01, filter: 600 });
    },

    // short jaunty fanfare, about 1.5 s
    win(t) {
      const seq = [
        [0, 'D4', 0.16], [0.16, 'Fs4', 0.16], [0.32, 'A4', 0.16], [0.48, 'D5', 0.3],
        [0.72, 'A4', 0.12], [0.84, 'D5', 0.12], [0.96, 'Fs5', 0.12],
      ];
      for (let i = 0; i < seq.length; i++) brass(t + seq[i][0], NOTE[seq[i][1]], seq[i][2], 0.14);
      brass(t + 1.02, NOTE.D5, 0.46, 0.1);
      brass(t + 1.02, NOTE.Fs5, 0.46, 0.1);
      brass(t + 1.02, NOTE.A5, 0.46, 0.1);
    },

    // descending minor phrase, about 1.5 s
    lose(t) {
      const seq = [
        [0, NOTE.D4, 0.32], [0.3, NOTE.C4, 0.32], [0.6, NOTE.Bb3, 0.34], [0.92, NOTE.A3, 0.6],
      ];
      for (let i = 0; i < seq.length; i++) {
        tone(t + seq[i][0], { type: 'sawtooth', freq: seq[i][1], dur: seq[i][2], gain: 0.13, attack: 0.03, filter: 900, q: 0.8 });
        tone(t + seq[i][0], { type: 'triangle', freq: seq[i][1] * 0.5, dur: seq[i][2], gain: 0.1, attack: 0.04 });
      }
      tone(t + 0.92, { type: 'sine', freq: NOTE.A2, dur: 0.7, gain: 0.16, attack: 0.05 });
    },
  };

  // ---------- music voices ----------
  function schedulePad(t, chordName) {
    if (!padFilter) return;
    const voices = CHORDS[chordName];
    if (!voices) return;
    const dur = BAR;
    const attack = 0.28;
    const hold = Math.max(0.3, dur - 0.45);
    for (let i = 0; i < voices.length; i++) {
      const f = NOTE[voices[i]];
      for (let d = 0; d < 2; d++) {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = f;
        osc.detune.value = d === 0 ? -7 : 7;
        const g = ctx.createGain();
        const peak = 0.075;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(peak, t + attack);
        g.gain.setValueAtTime(peak, t + hold);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.12);
        osc.connect(g);
        g.connect(padFilter);
        osc.start(t);
        osc.stop(t + dur + 0.16);
      }
    }
  }

  function scheduleBass(t, chordName, second) {
    if (!bassFilter) return;
    const root = BASS_ROOT[chordName];
    if (!root) return;
    const freq = second ? root * 1.5 : root;
    const dur = second ? 0.35 : 0.5;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = freq;
    osc.detune.value = -3;
    const sub = ctx.createOscillator();
    sub.type = 'triangle';
    sub.frequency.value = freq;
    const g = ctx.createGain();
    const peak = second ? 0.3 : 0.4;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g);
    sub.connect(g);
    g.connect(bassFilter);
    osc.start(t);
    sub.start(t);
    osc.stop(t + dur + 0.03);
    sub.stop(t + dur + 0.03);
  }

  function scheduleMelody(t, name) {
    if (!melodyFilter) return;
    const f = NOTE[name];
    if (!f) return;
    const dur = 0.34;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = f;
    const sub = ctx.createOscillator();
    sub.type = 'sine';
    sub.frequency.value = f * 0.5;
    const subGain = ctx.createGain();
    subGain.gain.value = 0.25;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.23, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g);
    sub.connect(subGain);
    subGain.connect(g);
    g.connect(melodyFilter);
    osc.start(t);
    sub.start(t);
    osc.stop(t + dur + 0.03);
    sub.stop(t + dur + 0.03);
  }

  function scheduleShaker(t, accent) {
    if (!shakerGain) return;
    noiseHit(t, {
      dur: 0.035,
      freq: (5200 + Math.random() * 2200) * pv(0.04),
      q: 1.4,
      gain: 0.05 + 0.05 * accent,
      attack: 0.003,
    }, shakerGain);
  }

  function scheduleStep(n, t) {
    const bar = Math.floor(n / 6);
    const slot = n % 6;
    const chord = PROGRESSION[bar % PROGRESSION.length];
    if (slot === 0) {
      schedulePad(t, chord);
      scheduleBass(t, chord, false);
    }
    if (slot === 3) scheduleBass(t, chord, true);
    if (intensity > 0.25 && (slot === 1 || slot === 4 || (intensity > 0.7 && slot === 5))) {
      scheduleShaker(t, slot === 4 ? 1 : 0.6);
    }
    const line = MELODY[bar % MELODY.length];
    const name = line[slot];
    if (name) scheduleMelody(t, name);
  }

  function tickScheduler() {
    try {
      if (!ctx || !musicOn || docHidden() || ctx.state === 'closed') return;
      const now = ctx.currentTime;
      if (nextStepTime < now - 0.2) nextStepTime = now + 0.05;
      const horizon = now + LOOKAHEAD;
      let guard = 0;
      while (nextStepTime < horizon && guard++ < 64) {
        scheduleStep(step, nextStepTime);
        nextStepTime += EIGHTH;
        step++;
      }
    } catch (e) { /* never let the scheduler throw */ }
  }

  function stopScheduler() {
    if (timer !== null) {
      try { clearInterval(timer); } catch (e) { /* ignore */ }
      timer = null;
    }
  }

  function startScheduler() {
    if (timer !== null || !ctx || !musicOn || !synthActive || docHidden()) return;
    if (nextStepTime < ctx.currentTime) nextStepTime = ctx.currentTime + 0.06;
    tickScheduler();
    timer = setInterval(tickScheduler, SCHED_MS);
  }

  function startAmbience(now) {
    if (ambience || !ctx) return;
    const buf = getNoise();
    if (!buf) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 230;
    lp.Q.value = 0.6;
    const g = ctx.createGain();
    g.gain.value = 0.0001;
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.06;
    const depth = ctx.createGain();
    depth.gain.value = 0.045;
    lfo.connect(depth);
    depth.connect(g.gain);
    src.connect(lp);
    lp.connect(g);
    g.connect(musicGate);
    g.gain.setValueAtTime(0.0001, now + 0.01);
    g.gain.linearRampToValueAtTime(0.11, now + 2.5);
    try {
      src.start(now + 0.01);
      lfo.start(now + 0.01);
    } catch (e) { /* ignore */ }
    ambience = { src: src, lfo: lfo, g: g };
  }

  function stopAmbience(now) {
    if (!ambience) return;
    const a = ambience;
    ambience = null;
    try {
      a.g.gain.cancelScheduledValues(now);
      a.g.gain.setValueAtTime(a.g.gain.value, now);
      a.g.gain.linearRampToValueAtTime(0.0001, now + 0.4);
      a.src.stop(now + 0.5);
      a.lfo.stop(now + 0.5);
    } catch (e) { /* ignore */ }
  }

  function startSynth() {
    if (!ctx || !musicGate || synthActive) return;
    synthActive = true;
    const now = ctx.currentTime;
    musicGate.gain.cancelScheduledValues(now);
    musicGate.gain.setValueAtTime(musicGate.gain.value, now);
    musicGate.gain.linearRampToValueAtTime(1, now + 0.25);
    startAmbience(now);
    step = 0;
    nextStepTime = now + 0.06;
    startScheduler();
  }

  function fadeSynthOut(seconds) {
    stopScheduler();
    synthActive = false;
    if (!ctx || !musicGate) return;
    const now = ctx.currentTime;
    musicGate.gain.cancelScheduledValues(now);
    musicGate.gain.setValueAtTime(musicGate.gain.value, now);
    musicGate.gain.linearRampToValueAtTime(0, now + Math.max(0.05, seconds));
    stopAmbience(now);
  }

  function startLoop(fadeSec) {
    if (!ctx || !musicBus || loopNodes || !recordings.music) return;
    try {
      const now = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = recordings.music;
      src.loop = true;
      src.loopStart = 0;
      src.loopEnd = recordings.music.duration;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(1, now + Math.max(0.05, fadeSec || 0.5));
      src.connect(g);
      g.connect(musicBus);
      src.start(now);
      const nodes = { src: src, gain: g };
      loopNodes = nodes;
      loopPaused = false;
      src.onended = function () {
        if (loopNodes === nodes) loopNodes = null;
      };
    } catch (e) { /* ignore */ }
  }

  function stopLoop(fadeSec) {
    if (!loopNodes) return;
    const nodes = loopNodes;
    loopNodes = null;
    loopPaused = false;
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const fade = Math.max(0.02, fadeSec || 0.35);
      nodes.gain.gain.cancelScheduledValues(now);
      nodes.gain.gain.setValueAtTime(nodes.gain.gain.value, now);
      nodes.gain.gain.linearRampToValueAtTime(0.0001, now + fade);
      nodes.src.stop(now + fade + 0.1);
    } catch (e) { /* ignore */ }
  }

  function pauseLoop() {
    if (!loopNodes || !ctx) return;
    try {
      const now = ctx.currentTime;
      loopNodes.gain.gain.cancelScheduledValues(now);
      loopNodes.gain.gain.setValueAtTime(0.0001, now);
      loopPaused = true;
    } catch (e) { /* ignore */ }
  }

  function resumeLoop() {
    if (!loopNodes || !ctx) return;
    try {
      const now = ctx.currentTime;
      loopNodes.gain.gain.cancelScheduledValues(now);
      loopNodes.gain.gain.setValueAtTime(loopNodes.gain.gain.value, now);
      loopNodes.gain.gain.linearRampToValueAtTime(1, now + 0.3);
      loopPaused = false;
    } catch (e) { /* ignore */ }
  }

  function startMusic() {
    if (!ctx || !musicGate || musicActive) return;
    musicActive = true;
    if (docHidden()) return;
    if (recordings.music) {
      stopScheduler();
      synthActive = false;
      startLoop(0.8);
    } else {
      startSynth();
    }
  }

  function stopMusic() {
    musicActive = false;
    synthActive = false;
    stopScheduler();
    stopAmbience(ctx ? ctx.currentTime : 0);
    if (ctx && musicGate) {
      const now = ctx.currentTime;
      const fade = docHidden() ? 0.03 : 0.3;
      musicGate.gain.cancelScheduledValues(now);
      musicGate.gain.setValueAtTime(musicGate.gain.value, now);
      musicGate.gain.linearRampToValueAtTime(0, now + fade);
    }
    stopLoop(docHidden() ? 0.03 : 0.35);
  }

  function onMusicLoaded() {
    try {
      if (!ctx || !musicOn || !musicActive || docHidden()) return;
      if (synthActive) {
        startLoop(1);
        if (loopNodes) fadeSynthOut(1);
      } else if (!loopNodes) {
        startLoop(0.5);
      }
    } catch (e) { /* ignore */ }
  }

  function onVisibilityChange() {
    try {
      if (!ctx) return;
      if (docHidden()) {
        stopScheduler();
        pauseLoop();
        return;
      }
      resumeContext();
      if (!musicOn || !musicActive) return;
      if (loopNodes) {
        if (loopPaused) resumeLoop();
      } else if (synthActive) {
        if (recordings.music) {
          startLoop(0.5);
          if (loopNodes) fadeSynthOut(1);
        } else {
          if (nextStepTime < ctx.currentTime) nextStepTime = ctx.currentTime + 0.06;
          startScheduler();
        }
      } else if (recordings.music) {
        startLoop(0.4);
      } else {
        startSynth();
      }
    } catch (e) { /* ignore */ }
  }

  function bindVisibility() {
    if (visibilityBound) return;
    if (typeof document === 'undefined' || !document || typeof document.addEventListener !== 'function') return;
    visibilityBound = true;
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  // ---------- recorded foley loading ----------
  function decodeRecording(arrayBuffer) {
    return new Promise(function (resolve, reject) {
      if (!ctx || typeof ctx.decodeAudioData !== 'function') {
        reject(new Error('no decoder'));
        return;
      }
      let settled = false;
      const ok = function (buf) {
        if (!settled) { settled = true; resolve(buf); }
      };
      const bad = function (err) {
        if (!settled) { settled = true; reject(err || new Error('decode failed')); }
      };
      let p;
      try {
        p = ctx.decodeAudioData(arrayBuffer, ok, bad);
      } catch (e) {
        bad(e);
        return;
      }
      if (p && typeof p.then === 'function') p.then(ok, bad);
    });
  }

  // Tries each source in order (asset library, then the repo file); synthesis stays when none decodes.
  function loadRecording(name, urls) {
    try {
      if (typeof fetch !== 'function' || !urls.length) return;
      fetch(urls[0])
        .then(function (res) {
          if (!res || !res.ok) throw new Error('audio fetch ' + (res ? res.status : 'failed'));
          return res.arrayBuffer();
        })
        .then(decodeRecording)
        .then(function (buf) {
          if (!buf || !(buf.duration > 0)) throw new Error('empty recording');
          recordings[name] = buf;
          if (name === 'music') onMusicLoaded();
        })
        .catch(function (err) {
          if (urls.length > 1) { loadRecording(name, urls.slice(1)); return; }
          try {
            if (typeof console !== 'undefined' && console.debug) {
              console.debug('Bluff Harbour audio: ' + name + ' falls back to synth (' + (err && err.message ? err.message : err) + ')');
            }
          } catch (e) { /* ignore */ }
        });
    } catch (e) { /* ignore */ }
  }

  function loadRecordings() {
    if (recordingsStarted || !ctx) return;
    recordingsStarted = true;
    const names = Object.keys(RECORDED_URLS);
    for (let i = 0; i < names.length; i++) loadRecording(names[i], [RECORDED_URLS[names[i]], recordedFile(names[i])]);
  }

  // ---------- graph ----------
  function buildGraph() {
    const now = ctx.currentTime;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 20;
    comp.ratio.value = 4;
    comp.attack.value = 0.004;
    comp.release.value = 0.24;
    master = ctx.createGain();
    master.gain.value = 0;
    sfxBus = ctx.createGain();
    sfxBus.gain.value = dbToGain(DB_SFX);
    musicBus = ctx.createGain();
    musicBus.gain.value = dbToGain(DB_MUSIC);
    sfxBus.connect(comp);
    musicTone = ctx.createBiquadFilter();
    musicTone.type = 'lowpass';
    musicTone.Q.value = 0.6;
    musicTone.frequency.value = musicCutoff();
    musicBus.connect(musicTone);
    musicTone.connect(comp);
    comp.connect(master);
    master.connect(ctx.destination);
    master.gain.linearRampToValueAtTime(muted ? 0 : 1, now + 0.15);

    musicGate = ctx.createGain();
    musicGate.gain.value = 0;
    musicGate.connect(musicBus);

    padFilter = ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    padFilter.frequency.value = padCutoff();
    padFilter.Q.value = 0.9;
    padGain = ctx.createGain();
    padGain.gain.value = 0.85;
    padFilter.connect(padGain);
    padGain.connect(musicGate);

    bassFilter = ctx.createBiquadFilter();
    bassFilter.type = 'lowpass';
    bassFilter.frequency.value = 700;
    bassFilter.Q.value = 0.7;
    bassGain = ctx.createGain();
    bassGain.gain.value = 0.7;
    bassFilter.connect(bassGain);
    bassGain.connect(musicGate);

    melodyFilter = ctx.createBiquadFilter();
    melodyFilter.type = 'lowpass';
    melodyFilter.frequency.value = 3000;
    melodyFilter.Q.value = 0.6;
    melodyGain = ctx.createGain();
    melodyGain.gain.value = 0.7;
    melodyFilter.connect(melodyGain);
    melodyGain.connect(musicGate);

    shakerGain = ctx.createGain();
    shakerGain.gain.value = intensity;
    shakerGain.connect(musicGate);
  }

  function resetGraph() {
    try { stopScheduler(); } catch (e) { /* ignore */ }
    musicActive = false;
    synthActive = false;
    loopNodes = null;
    loopPaused = false;
    ctx = null;
    master = null;
    sfxBus = null;
    musicBus = null;
    musicGate = null;
    musicTone = null;
    padFilter = null;
    padGain = null;
    bassFilter = null;
    bassGain = null;
    melodyFilter = null;
    melodyGain = null;
    shakerGain = null;
    noiseBuf = null;
    ambience = null;
  }

  // ---------- public API ----------
  function unlock() {
    try {
      if (!ctx) {
        const AC = getAudioContextCtor();
        if (!AC) return;
        try {
          ctx = new AC();
          buildGraph();
          bindVisibility();
        } catch (e) {
          resetGraph();
          return;
        }
      }
      resumeContext();
      loadRecordings();
      if (musicOn && !musicActive) startMusic();
    } catch (e) { /* never throw */ }
  }

  function setMuted(value) {
    muted = !!value;
    try {
      if (!ctx || !master) return;
      const now = ctx.currentTime;
      const target = muted ? 0 : 1;
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(master.gain.value, now);
      master.gain.linearRampToValueAtTime(target, now + 0.08);
    } catch (e) { /* never throw */ }
  }

  function isMuted() {
    return muted;
  }

  // Plays a decoded ElevenLabs one-shot on the sfx bus with a little pitch variation.
  function playRecording(name) {
    const buf = recordings[name];
    if (!buf || !ctx || !sfxBus) return false;
    try {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = 1 + (Math.random() * 2 - 1) * 0.04;
      const g = ctx.createGain();
      g.gain.value = 0.8;
      src.connect(g);
      g.connect(sfxBus);
      src.start(ctx.currentTime + 0.004);
      return true;
    } catch (e) {
      return false;
    }
  }

  function sfx(name) {
    try {
      if (!ctx || muted || ctx.state === 'closed') return;
      if (typeof name !== 'string') return;
      if (!Object.prototype.hasOwnProperty.call(SFX, name)) return;
      const fn = SFX[name];
      if (typeof fn !== 'function') return;
      const now = ctx.currentTime;
      const gap = SFX_GAP[name] || 0.05;
      if (now - (name in lastSfx ? lastSfx[name] : -1e9) < gap) return;
      lastSfx[name] = now;
      if (name === 'rattle' || name === 'lift' || name === 'splash') {
        if (playRecording(name)) return;
      }
      fn(now + 0.004);
    } catch (e) { /* never throw */ }
  }

  function music(on) {
    try {
      const want = !!on;
      if (want === musicOn) {
        if (want && ctx && synthActive && timer === null && !docHidden()) startScheduler();
        return;
      }
      musicOn = want;
      if (!ctx) return;
      if (want) startMusic();
      else stopMusic();
    } catch (e) { /* never throw */ }
  }

  function setIntensity(value) {
    try {
      const v = Number(value);
      intensity = Math.max(0, Math.min(1, isFinite(v) ? v : 0));
      if (!ctx || !padFilter) return;
      const now = ctx.currentTime;
      padFilter.frequency.cancelScheduledValues(now);
      padFilter.frequency.setValueAtTime(padFilter.frequency.value, now);
      padFilter.frequency.linearRampToValueAtTime(padCutoff(), now + 0.4);
      if (musicTone) {
        musicTone.frequency.cancelScheduledValues(now);
        musicTone.frequency.setValueAtTime(musicTone.frequency.value, now);
        musicTone.frequency.linearRampToValueAtTime(musicCutoff(), now + 0.4);
      }
      if (shakerGain) {
        shakerGain.gain.cancelScheduledValues(now);
        shakerGain.gain.setValueAtTime(shakerGain.gain.value, now);
        shakerGain.gain.linearRampToValueAtTime(intensity, now + 0.4);
      }
    } catch (e) { /* never throw */ }
  }

  return { unlock: unlock, setMuted: setMuted, isMuted: isMuted, sfx: sfx, music: music, setIntensity: setIntensity };
}
