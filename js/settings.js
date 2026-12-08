// Settings live in localStorage on this device only (API keys included).

const KEY = 'voice-reader-settings';

const DEFAULTS = {
  defaultEngine: 'browser', // 'browser' | 'elevenlabs' | 'openai'
  browserVoice: '', // voiceURI
  elevenKey: '',
  elevenVoice: '',
  elevenVoiceName: '',
  elevenModel: 'eleven_flash_v2_5',
  openaiKey: '',
  openaiVoice: 'nova',
  openaiModel: 'gpt-4o-mini-tts',
  openaiInstructions: '',
  rate: 1,
  fontSize: 20,
  theme: 'dark',
  cacheAudio: true,
};

let current = { ...DEFAULTS, ...safeParse(localStorage.getItem(KEY)) };

function safeParse(s) {
  try {
    return JSON.parse(s) || {};
  } catch {
    return {};
  }
}

export const settings = {
  get: (k) => current[k],
  all: () => ({ ...current }),
  set(patch) {
    current = { ...current, ...patch };
    localStorage.setItem(KEY, JSON.stringify(current));
  },
};

export const ENGINE_LABELS = {
  browser: 'Device voice (free)',
  elevenlabs: 'ElevenLabs',
  openai: 'OpenAI',
};

export function engineReady(engine) {
  if (engine === 'elevenlabs') return !!(current.elevenKey && current.elevenVoice);
  if (engine === 'openai') return !!current.openaiKey;
  return 'speechSynthesis' in window;
}
