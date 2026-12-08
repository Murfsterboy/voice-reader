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
  theme: 'auto', // 'auto' | 'light' | 'sepia' | 'dark'
  font: 'serif', // 'serif' | 'sans' | 'readable'
  lineSpacing: 1.7, // 1.4 | 1.7 | 2
  pageWidth: 'wide', // 'narrow' | 'medium' | 'wide'
  focusMode: false,
  ocrLangs: 'eng', // Tesseract language codes joined with '+', e.g. 'eng+fra'
  cacheAudio: true,
  // Google Drive sync
  driveClientId: '',
  driveConnected: false,
  driveAutoSync: true,
  lastSync: 0,
  // Web articles: optional own helper (workers/article-proxy.js)
  articleHelper: '',
  // Second voice for quoted dialogue
  dialogueVoices: false,
  browserVoice2: '',
  elevenVoice2: '',
  elevenVoice2Name: '',
  openaiVoice2: 'onyx',
};

export const DEFAULTS_KEYS = Object.keys(DEFAULTS);
export const SECRET_KEYS = ['elevenKey', 'openaiKey'];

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
