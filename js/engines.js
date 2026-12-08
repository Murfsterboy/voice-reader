// Cloud voice providers. Each returns an object with a stable cacheId
// and synthesize(text) -> Promise<Blob> (MP3).

import { settings } from './settings.js';

async function apiError(res, provider) {
  let detail = '';
  try {
    const body = await res.json();
    detail =
      body?.detail?.message || body?.detail?.status || body?.error?.message ||
      (typeof body?.detail === 'string' ? body.detail : '') || JSON.stringify(body);
  } catch {
    detail = res.statusText;
  }
  if (res.status === 401) return new Error(`${provider}: API key was rejected. Check it in Settings.`);
  if (res.status === 429) return new Error(`${provider}: rate limit or quota reached. ${detail}`);
  return new Error(`${provider} error ${res.status}: ${detail}`);
}

export const ELEVEN_MODELS = [
  ['eleven_flash_v2_5', 'Flash v2.5 (fast, half price)'],
  ['eleven_multilingual_v2', 'Multilingual v2 (best quality)'],
  ['eleven_turbo_v2_5', 'Turbo v2.5'],
];

export const elevenlabs = {
  // voice: optional voice id overriding the saved one (used for the dialogue voice)
  create({ voice } = {}) {
    const { elevenKey, elevenModel } = settings.all();
    const elevenVoice = voice || settings.get('elevenVoice');
    return {
      id: 'elevenlabs',
      cacheId: `el|${elevenVoice}|${elevenModel}`,
      async synthesize(text, signal) {
        const res = await fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenVoice)}?output_format=mp3_44100_64`,
          {
            method: 'POST',
            signal,
            headers: { 'xi-api-key': elevenKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
            body: JSON.stringify({ text, model_id: elevenModel }),
          }
        );
        if (!res.ok) throw await apiError(res, 'ElevenLabs');
        return res.blob();
      },
    };
  },
  async listVoices(key) {
    const res = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': key } });
    if (!res.ok) throw await apiError(res, 'ElevenLabs');
    const { voices } = await res.json();
    return voices
      .map((v) => ({ id: v.voice_id, name: v.name, detail: [v.labels?.accent, v.labels?.gender, v.category].filter(Boolean).join(' · ') }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
  async usage(key) {
    const res = await fetch('https://api.elevenlabs.io/v1/user/subscription', { headers: { 'xi-api-key': key } });
    if (!res.ok) throw await apiError(res, 'ElevenLabs');
    const s = await res.json();
    return { used: s.character_count, limit: s.character_limit, tier: s.tier, resetsAt: s.next_character_count_reset_unix };
  },
};

export const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'];
export const OPENAI_MODELS = [
  ['gpt-4o-mini-tts', 'gpt-4o-mini-tts (natural, steerable)'],
  ['tts-1', 'tts-1 (fast)'],
  ['tts-1-hd', 'tts-1-hd (higher quality)'],
];

export const openai = {
  create({ voice } = {}) {
    const { openaiKey, openaiModel, openaiInstructions } = settings.all();
    const openaiVoice = voice || settings.get('openaiVoice');
    const instructions = openaiModel === 'gpt-4o-mini-tts' ? openaiInstructions.trim() : '';
    return {
      id: 'openai',
      cacheId: `oa|${openaiVoice}|${openaiModel}|${instructions}`,
      async synthesize(text, signal) {
        const body = { model: openaiModel, voice: openaiVoice, input: text, response_format: 'mp3' };
        if (instructions) body.instructions = instructions;
        const res = await fetch('https://api.openai.com/v1/audio/speech', {
          method: 'POST',
          signal,
          headers: { Authorization: `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw await apiError(res, 'OpenAI');
        return res.blob();
      },
    };
  },
};

export function createCloudProvider(engine, opts) {
  if (engine === 'elevenlabs') return elevenlabs.create(opts);
  if (engine === 'openai') return openai.create(opts);
  throw new Error('Unknown engine ' + engine);
}

// Device voices load asynchronously on most browsers.
let voicesPromise;
export function getBrowserVoices() {
  const now = 'speechSynthesis' in window ? speechSynthesis.getVoices() : [];
  if (now.length) return Promise.resolve(now);
  return (voicesPromise ||= new Promise((resolve) => {
    if (!('speechSynthesis' in window)) return resolve([]);
    const voices = speechSynthesis.getVoices();
    if (voices.length) return resolve(voices);
    const done = () => resolve(speechSynthesis.getVoices());
    speechSynthesis.addEventListener('voiceschanged', done, { once: true });
    setTimeout(done, 1500);
  }).then((v) => {
    if (!v.length) voicesPromise = null; // try again next time
    return v;
  }));
}
