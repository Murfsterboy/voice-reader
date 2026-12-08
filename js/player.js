// Two players with the same interface:
//   play(index)  pause()  toggle()  seek(index)  setRate(r)  destroy()
//   .index  .playing
// Callbacks: onSentence(i), onWord(i, start, end), onState(state, message)
// state is one of 'playing' | 'paused' | 'loading' | 'ended' | 'error'
//
// Both support a second voice for quoted dialogue (see segments.js).

import { speakable } from './text.js';
import { audioCache, sha256 } from './db.js';
import { settings } from './settings.js';
import { buildSegments, piecesBySentence } from './segments.js';

class BasePlayer {
  constructor(sentences, cb) {
    this.sentences = sentences;
    this.cb = cb;
    this.index = 0;
    this.playing = false;
    this.gen = 0; // bumps on every restart so stale async events are ignored
  }
  toggle() {
    this.playing ? this.pause() : this.play(this.index);
  }
  emitSentence(i) {
    this.index = i;
    this.cb.onSentence?.(i);
  }
}

// ---------- Device voices (Web Speech API) ----------
export class BrowserPlayer extends BasePlayer {
  // voices: { n: narration voice, d: dialogue voice } (either may be null = system default)
  constructor(sentences, cb, { voice, voices, rate, dialogue = false }) {
    super(sentences, cb);
    this.voices = voices || { n: voice || null, d: voice || null };
    this.rate = rate;
    this.byS = piecesBySentence(sentences, dialogue);
  }

  play(i = this.index) {
    const gen = ++this.gen;
    this.playing = true;
    speechSynthesis.cancel();
    this.cb.onState?.('playing');
    // Chrome needs a tick after cancel() before speak() is reliable.
    setTimeout(() => gen === this.gen && this.speak(i, 0, gen), 60);
  }

  speak(i, k, gen) {
    if (i >= this.sentences.length) {
      this.playing = false;
      this.cb.onState?.('ended');
      return;
    }
    if (k === 0) this.emitSentence(i);
    const piece = this.byS[i][k];
    if (!piece) return this.speak(i + 1, 0, gen);
    const original = this.sentences[i].t;
    const raw = original.slice(piece.start, piece.end);
    const lead = raw.length - raw.trimStart().length;
    const text = speakable(raw);
    const next = () => (k + 1 < this.byS[i].length ? this.speak(i, k + 1, gen) : this.speak(i + 1, 0, gen));
    if (!text) return next();
    const u = new SpeechSynthesisUtterance(text);
    const voice = piece.d ? this.voices.d : this.voices.n;
    if (voice) {
      u.voice = voice;
      u.lang = voice.lang;
    }
    u.rate = this.rate;
    const exact = text === raw.trim();
    const base = piece.start + lead;
    u.onboundary = (e) => {
      if (gen !== this.gen || !exact || e.name !== 'word') return;
      const len = e.charLength || (text.slice(e.charIndex).match(/^\S+/) || [''])[0].length;
      this.cb.onWord?.(i, base + e.charIndex, base + e.charIndex + len);
    };
    u.onend = () => {
      if (gen !== this.gen || !this.playing) return;
      next();
    };
    u.onerror = (e) => {
      if (gen !== this.gen || e.error === 'interrupted' || e.error === 'canceled') return;
      this.playing = false;
      this.cb.onState?.('error', `Speech error: ${e.error}`);
    };
    speechSynthesis.speak(u);
  }

  pause() {
    // pause()/resume() are unreliable on Android, so stop and restart the sentence instead.
    this.gen++;
    this.playing = false;
    speechSynthesis.cancel();
    this.cb.onState?.('paused');
  }

  seek(i) {
    this.index = Math.max(0, Math.min(i, this.sentences.length - 1));
    if (this.playing) this.play(this.index);
    else this.cb.onSentence?.(this.index);
  }

  setRate(r) {
    this.rate = r;
    if (this.playing) this.play(this.index);
  }

  destroy() {
    this.gen++;
    this.playing = false;
    speechSynthesis.cancel();
  }
}

// ---------- Cloud audio, shared by playback and "download ahead" ----------
const pending = new Map(); // cache key -> Promise<Blob>

export function segmentKey(provider, text) {
  return provider.cacheId + '|' + text;
}

// Get a segment's audio: from the on-device cache if present, otherwise synthesize.
// store: 'auto' follows the "keep cloud audio" setting; true always stores (downloads).
export function segmentAudio(provider, text, { store = 'auto' } = {}) {
  const key = segmentKey(provider, text);
  if (pending.has(key)) return pending.get(key);
  const p = (async () => {
    const hash = await sha256(key);
    const hit = await audioCache.get(hash).catch(() => null);
    if (hit) return hit;
    const blob = await provider.synthesize(text);
    if (store === true || (store === 'auto' && settings.get('cacheAudio'))) {
      await audioCache.put(hash, blob).catch(() => {});
    }
    return blob;
  })();
  pending.set(key, p);
  // Only de-duplicates requests in flight; the on-device cache is the lasting store.
  p.finally(() => pending.delete(key)).catch(() => {});
  return p;
}

export async function isSegmentCached(provider, text) {
  const hash = await sha256(segmentKey(provider, text));
  return !!(await audioCache.get(hash).catch(() => null));
}

export async function deleteSegment(provider, text) {
  await audioCache.delete(await sha256(segmentKey(provider, text))).catch(() => {});
}

// ---------- Cloud voices (MP3 per segment) ----------
export class CloudPlayer extends BasePlayer {
  // providers: { n: narration provider, d: dialogue provider }
  constructor(sentences, cb, { provider, providers, rate, dialogue = false, chapters = [] }) {
    super(sentences, cb);
    this.providers = providers || { n: provider, d: provider };
    this.rate = rate;
    this.plan = buildSegments(sentences, { dialogue, chapters });
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.seg = -1; // index of the loaded segment
    this.url = null;

    this.audio.addEventListener('timeupdate', () => this.track());
    this.audio.addEventListener('ended', () => {
      if (!this.playing || this.seg < 0) return;
      if (this.seg + 1 >= this.plan.segments.length) {
        this.playing = false;
        this.emitSentence(this.sentences.length - 1);
        this.cb.onState?.('ended');
      } else {
        this.startSegment(this.seg + 1, 0);
      }
    });
    this.audio.addEventListener('pause', () => {
      // OS-level pauses (headphones unplugged, lock-screen button) keep the UI in sync.
      if (this.playing && !this.audio.ended && this.audio.src) {
        this.playing = false;
        this.cb.onState?.('paused');
      }
    });
    this.audio.addEventListener('play', () => {
      if (!this.playing) {
        this.playing = true;
        this.cb.onState?.('playing');
      }
    });
  }

  providerFor(seg) {
    return seg.d ? this.providers.d : this.providers.n;
  }

  getAudio(k) {
    const seg = this.plan.segments[k];
    return segmentAudio(this.providerFor(seg), seg.text);
  }

  play(i = this.index) {
    // Resume in place if paused inside the loaded segment at this sentence.
    if (this.seg >= 0 && this.audio.src && i === this.index && this.segHas(this.seg, i)) {
      this.playing = true;
      this.cb.onState?.('playing');
      this.audio.play().catch((e) => this.fail(e));
      return;
    }
    this.start(i);
  }

  segHas(k, i) {
    return this.plan.segments[k]?.pieces.some((p) => p.i === i);
  }

  start(i) {
    i = Math.max(0, Math.min(i, this.sentences.length - 1));
    const k = this.plan.firstSeg[i];
    if (k < 0) {
      this.playing = false;
      this.emitSentence(i);
      return this.cb.onState?.('ended');
    }
    const piece = this.plan.segments[k].pieces.find((p) => p.i === i);
    this.emitSentence(i);
    this.startSegment(k, piece ? piece.off : 0);
  }

  async startSegment(k, offChars) {
    const gen = ++this.gen;
    this.playing = true;
    const seg = this.plan.segments[k];
    if (offChars === 0) this.emitSentence(seg.pieces[0].i);
    this.cb.onState?.('loading');
    let blob;
    try {
      blob = await this.getAudio(k);
    } catch (e) {
      if (gen === this.gen) this.fail(e);
      return;
    }
    if (gen !== this.gen) return;
    this.seg = k;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    this.audio.src = this.url;
    this.audio.playbackRate = this.rate;
    if (offChars > 0) {
      // Starting mid-segment: jump to the sentence's estimated position.
      await new Promise((r) => {
        if (this.audio.readyState >= 1) return r();
        this.audio.addEventListener('loadedmetadata', r, { once: true });
        this.audio.addEventListener('error', r, { once: true });
      });
      if (gen !== this.gen) return;
      const d = this.audio.duration;
      if (d && isFinite(d)) this.audio.currentTime = Math.max(0, (offChars / seg.text.length) * d - 0.25);
    }
    try {
      await this.audio.play();
      if (gen !== this.gen) return;
      this.audio.playbackRate = this.rate;
      this.cb.onState?.('playing');
    } catch (e) {
      if (gen === this.gen) this.fail(e);
      return;
    }
    // Fetch the next two segments while this one plays.
    for (const n of [k + 1, k + 2]) if (n < this.plan.segments.length) this.getAudio(n).catch(() => {});
  }

  // Estimate which sentence is being spoken from the playback position.
  track() {
    const seg = this.plan.segments[this.seg];
    const d = this.audio.duration;
    if (!seg || !d || !isFinite(d) || !this.playing) return;
    const pos = (this.audio.currentTime / d) * seg.text.length;
    const piece = seg.pieces.find((p) => pos < p.end) || seg.pieces[seg.pieces.length - 1];
    if (piece.i !== this.index) this.emitSentence(piece.i);
  }

  fail(e) {
    this.playing = false;
    this.cb.onState?.('error', e?.message || String(e));
  }

  pause() {
    this.gen++;
    this.playing = false;
    this.audio.pause();
    this.cb.onState?.('paused');
  }

  seek(i) {
    i = Math.max(0, Math.min(i, this.sentences.length - 1));
    if (this.playing) {
      this.start(i);
    } else {
      this.seg = -1;
      this.audio.removeAttribute('src');
      this.index = i;
      this.cb.onSentence?.(i);
    }
  }

  setRate(r) {
    this.rate = r;
    this.audio.playbackRate = r;
  }

  destroy() {
    this.gen++;
    this.playing = false;
    this.audio.pause();
    this.audio.removeAttribute('src');
    if (this.url) URL.revokeObjectURL(this.url);
  }
}
