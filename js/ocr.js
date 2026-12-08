// Text recognition for photos and scanned PDFs (Tesseract, runs on-device).
// The engine (~7 MB) and English data (~3 MB) load on first use and are then cached.

const base = new URL('../vendor/ocr/', import.meta.url).href;
let scriptP;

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

// Recognize a list of images (Blobs or canvases, or async functions returning one).
// Returns one text string per image.
export async function recognizeAll(images, onProgress) {
  onProgress?.('Loading text recognition…');
  await loadTesseract();
  let label = '';
  const worker = await window.Tesseract.createWorker('eng', 1, {
    workerPath: base + 'worker.min.js',
    corePath: base,
    langPath: base,
    gzip: true,
    logger: (m) => {
      if (m.status === 'recognizing text' && label) onProgress?.(`${label} ${Math.round(m.progress * 100)}%`);
      else if (m.status && m.status.includes('load')) onProgress?.('Preparing text recognition…');
    },
  });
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
