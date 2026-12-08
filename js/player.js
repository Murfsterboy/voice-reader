// Two players with the same interface:
//   play(index)  pause()  toggle()  seek(index)  setRate(r)  destroy()
//   .index  .playing
// Callbacks: onSentence(i), onWord(i, start, end), onState(state, message)
// state is one of 'playing' | 'paused' | 'loading' | 'ended' | 'error'

import { speakable } from './text.js';
import { audioCache, sha256 } from './db.js';
import { settings } from './settings.js';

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
    if (i !== this.index) {
      this.index = i;
    }
    this.cb.onSentence?.(i);
  }
}

// ---------- Device voices (Web Speech API) ----------
export class BrowserPlayer extends BasePlayer {
  constructor(sentences, cb, { voice, rate }) {
    super(sentences, cb);
    this.voice = voice;
    this.rate = rate;
  }

  play(i = this.index) {
    const gen = ++this.gen;
    this.playing = true;
    speechSynthesis.cancel();
    this.cb.onState?.('playing');
    // Chrome needs a tick after cancel() before speak() is reliable.
    setTimeout(() => gen === this.gen && this.speak(i, gen), 60);
  }

  speak(i, gen) {
    if (i >= this.sentences.length) {
      this.playing = false;
      this.cb.onState?.('ended');
      return;
    }
    this.emitSentence(i);
    const original = this.sentences[i].t;
    const text = speakable(original);
    if (!text) return this.speak(i + 1, gen);
    const u = new SpeechSynthesisUtterance(text);
    if (this.voice) {
      u.voice = this.voice;
      u.lang = this.voice.lang;
    }
    u.rate = this.rate;
    const exact = text === original;
    u.onboundary = (e) => {
      if (gen !== this.gen || !exact || e.name !== 'word') return;
      const len = e.charLength || (text.slice(e.charIndex).match(/^\S+/) || [''])[0].length;
      this.cb.onWord?.(i, e.charIndex, e.charIndex + len);
    };
    u.onend = () => {
      if (gen !== this.gen || !this.playing) return;
      this.speak(i + 1, gen);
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

// ---------- Cloud voices (MP3 per chunk of sentences) ----------
const FIRST_CHUNK = 220; // small first request so playback starts quickly
const NEXT_CHUNK = 900;

export class CloudPlayer extends BasePlayer {
  constructor(sentences, cb, { provider, rate }) {
    super(sentences, cb);
    this.provider = provider;
    this.rate = rate;
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.chunk = null;
    this.pending = new Map(); // text-key -> Promise<Blob>
    this.url = null;

    this.audio.addEventListener('timeupdate', () => this.track());
    this.audio.addEventListener('ended', () => {
      if (!this.playing || !this.chunk) return;
      if (this.chunk.end >= this.sentences.length) {
        this.playing = false;
        this.cb.onState?.('ended');
      } else {
        this.start(this.chunk.end, false);
      }
    });
    this.audio.addEventListener('pause', () => {
      // OS-level pauses (headphones unplugged, lock-screen button) keep the UI in sync.
      if (this.playing && !this.audio.ended && this.audio.src && !this.switching) {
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

  makeChunk(start, max) {
    let end = start;
    let text = '';
    const offsets = []; // cumulative char ends for each sentence in the chunk
    while (end < this.sentences.length) {
      const s = speakable(this.sentences[end].t);
      const next = text ? text + ' ' + s : s;
      if (text && next.length > max) break;
      text = next;
      offsets.push(text.length);
      end++;
      if (text.length > max) break;
    }
    return { start, end, text, offsets };
  }

  getAudio(chunk) {
    const key = this.provider.cacheId + '|' + chunk.text;
    if (this.pending.has(key)) return this.pending.get(key);
    const p = (async () => {
      const useCache = settings.get('cacheAudio');
      const hash = await sha256(key);
      if (useCache) {
        const hit = await audioCache.get(hash).catch(() => null);
        if (hit) return hit;
      }
      const blob = await this.provider.synthesize(chunk.text);
      if (useCache) audioCache.put(hash, blob).catch(() => {});
      return blob;
    })();
    this.pending.set(key, p);
    p.catch(() => this.pending.delete(key));
    if (this.pending.size > 6) this.pending.delete(this.pending.keys().next().value);
    return p;
  }

  play(i = this.index) {
    // Resume in place if we're paused inside the chunk that contains i.
    if (this.chunk && this.audio.src && i >= this.chunk.start && i < this.chunk.end && i === this.index) {
      this.playing = true;
      this.cb.onState?.('playing');
      this.audio.play().catch((e) => this.fail(e));
      return;
    }
    this.start(i, true);
  }

  async start(i, first) {
    const gen = ++this.gen;
    this.playing = true;
    i = Math.max(0, Math.min(i, this.sentences.length - 1));
    const chunk = this.makeChunk(i, first ? FIRST_CHUNK : NEXT_CHUNK);
    this.emitSentence(i);
    if (!chunk.text) {
      if (chunk.end >= this.sentences.length) {
        this.playing = false;
        return this.cb.onState?.('ended');
      }
      return this.start(chunk.end, first);
    }
    this.cb.onState?.('loading');
    let blob;
    try {
      blob = await this.getAudio(chunk);
    } catch (e) {
      if (gen === this.gen) this.fail(e);
      return;
    }
    if (gen !== this.gen) return;
    this.chunk = chunk;
    this.switching = true;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(blob);
    this.audio.src = this.url;
    this.audio.playbackRate = this.rate;
    this.switching = false;
    try {
      await this.audio.play();
      if (gen !== this.gen) return;
      this.cb.onState?.('playing');
    } catch (e) {
      if (gen === this.gen) this.fail(e);
      return;
    }
    // Prefetch the next chunk while this one plays.
    if (chunk.end < this.sentences.length) {
      this.getAudio(this.makeChunk(chunk.end, NEXT_CHUNK)).catch(() => {});
    }
  }

  // Estimate which sentence is being spoken from the playback position.
  track() {
    const c = this.chunk;
    const d = this.audio.duration;
    if (!c || !d || !isFinite(d)) return;
    const pos = (this.audio.currentTime / d) * c.text.length;
    let k = c.offsets.findIndex((end) => pos < end);
    if (k < 0) k = c.offsets.length - 1;
    const i = c.start + k;
    if (i !== this.index) this.emitSentence(i);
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
      this.start(i, true);
    } else {
      this.chunk = null;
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
