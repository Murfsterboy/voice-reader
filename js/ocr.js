// Text recognition for photos and scanned PDFs (Tesseract, runs on-device).
// The engine (~7 MB) and English data (~3 MB) load on first use and are then cached.

import { settings } from './settings.js';

const base = new URL('../vendor/ocr/', import.meta.url).href;
const CDN = (code) => `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${code}/4.0.0_best_int/${code}.traineddata.gz`;
let scriptP;

// [code, name]. English is bundled with the app; the others download on first use.
export const OCR_LANGS = [
  ['eng', 'English'], ['fra', 'French'], ['deu', 'German'], ['spa', 'Spanish'], ['ita', 'Italian'],
  ['por', 'Portuguese'], ['nld', 'Dutch'], ['pol', 'Polish'], ['swe', 'Swedish'], ['dan', 'Danish'],
  ['nor', 'Norwegian'], ['fin', 'Finnish'], ['rus', 'Russian'], ['ukr', 'Ukrainian'], ['tur', 'Turkish'],
  ['ell', 'Greek'], ['ara', 'Arabic'], ['hin', 'Hindi'], ['chi_sim', 'Chinese (Simplified)'],
  ['jpn', 'Japanese'], ['kor', 'Korean'],
];
const langName = (code) => OCR_LANGS.find((l) => l[0] === code)?.[1] || code;

function loadTesseract() {
  if (!scriptP) {
    scriptP = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = base + 'tesseract.min.js';
      el.onload = resolve;
      el.onerror = () => reject(new Error('Could not load the text-recognition engine.'));
      document.head.appendChild(el);
    });
  }
  return scriptP;
}

// Large photos slow recognition down a lot without improving it.
async function prepare(image) {
  if (image instanceof HTMLCanvasElement) return image;
  const bmp = await createImageBitmap(image);
  const MAX = 2600;
  const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return c;
}

// Language data for one non-bundled language, fetched from the CDN and kept in
// Cache Storage so it only downloads once. (Tesseract's own langPath is a single
// folder, but each CDN language lives in its own package, so we fetch them ourselves.)
// Not named 'voice-reader-*': sw.js deletes those when it updates.
async function langData(code) {
  const url = code === 'eng' ? base + 'eng.traineddata.gz' : CDN(code);
  try {
    const cache = await caches.open('vr-ocr-data');
    let res = await cache.match(url);
    if (!res) {
      res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      await cache.put(url, res.clone()).catch(() => {});
    }
    return { code, data: new Uint8Array(await res.arrayBuffer()) };
  } catch (e) {
    console.warn('OCR data download failed', url, e);
    throw new Error(`Couldn’t download the ${langName(code)} text data. Check your connection.`);
  }
}

// Recognize a list of images (Blobs or canvases, or async functions returning one).
// Returns one text string per image.
export async function recognizeAll(images, onProgress, langs = settings.get('ocrLangs')) {
  const codes = String(langs || 'eng').split('+').filter(Boolean);
  if (!codes.length) codes.push('eng');
  onProgress?.('Loading text recognition…');
  await loadTesseract();
  const bundled = codes.length === 1 && codes[0] === 'eng';
  let data = [];
  if (!bundled) {
    onProgress?.(`Downloading ${codes.filter((c) => c !== 'eng').map(langName).join(' and ')} text data…`);
    data = await Promise.all(codes.map(langData));
  }
  let label = '';
  const opts = {
    workerPath: base + 'worker.min.js',
    corePath: base,
    langPath: base,
    gzip: true,
    logger: (m) => {
      if (m.status === 'recognizing text' && label) onProgress?.(`${label} ${Math.round(m.progress * 100)}%`);
      else if (m.status && m.status.includes('load')) onProgress?.('Preparing text recognition…');
    },
  };
  // The worker starts with the bundled English. Other languages are loaded from data we
  // fetched ourselves, because Tesseract's langPath is a single folder for all languages
  // (and each CDN language lives in its own folder). Starting from a working worker matters:
  // creating it with no language leaves recognition broken.
  const worker = await window.Tesseract.createWorker('eng', 1, opts);
  if (!bundled) {
    try {
      await worker.loadLanguage(data);
      await worker.initialize(codes.join('+'), 1);
    } catch (e) {
      await worker.terminate();
      throw e;
    }
  }
  try {
    const out = [];
    for (let i = 0; i < images.length; i++) {
      label = images.length > 1 ? `Recognizing page ${i + 1} of ${images.length}…` : 'Recognizing text…';
      onProgress?.(label);
      let img = images[i];
      if (typeof img === 'function') img = await img();
      const { data } = await worker.recognize(await prepare(img));
      out.push(data.text || '');
    }
    return out;
  } finally {
    await worker.terminate();
  }
}
