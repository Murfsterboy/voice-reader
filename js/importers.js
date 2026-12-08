// Turn files into { title, paragraphs[], chapters?: [{ title, para }] }.
// Heavy libraries load only when needed.

import { paragraphsFromPlainText, normalizeWhitespace } from './text.js';

const BLOCK_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE', 'DT', 'DD',
  'FIGCAPTION', 'TD', 'TH', 'CAPTION', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER',
]);
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'NAV', 'HEAD', 'TEMPLATE']);
const IMAGE_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;

function stripExt(name) {
  return name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim() || 'Untitled';
}

const scriptPromises = {};
function loadScript(src) {
  if (!scriptPromises[src]) {
    scriptPromises[src] = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new Error('Could not load ' + src));
      document.head.appendChild(el);
    });
  }
  return scriptPromises[src];
}

// Extract readable blocks from an HTML/XHTML element: [{ text, h }] where h is
// the heading level (1–6) or 0 for ordinary text.
export function blocksFromDom(root) {
  const out = [];
  let buffer = '';
  let level = 0;
  const flush = () => {
    const t = normalizeWhitespace(buffer).replace(/\n/g, ' ').trim();
    if (t) out.push({ text: t, h: level });
    buffer = '';
  };
  const walk = (node) => {
    if (node.nodeType === 3) {
      buffer += node.nodeValue;
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag)) return;
    if (tag === 'BR') {
      buffer += ' ';
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    const h = /^H[1-6]$/.test(tag) ? +tag[1] : 0;
    if (isBlock) flush();
    const prevLevel = level;
    if (h) level = h;
    for (const child of node.childNodes) walk(child);
    if (isBlock) flush();
    level = prevLevel;
  };
  walk(root);
  flush();
  return out;
}

export function paragraphsFromDom(root) {
  return blocksFromDom(root).map((b) => b.text);
}

// Chapters from headings: use the top heading level that occurs more than once
// (so a single book-title <h1> doesn't hide the <h2> chapters).
function chaptersFromBlocks(blocks, offset = 0) {
  const counts = {};
  for (const b of blocks) if (b.h) counts[b.h] = (counts[b.h] || 0) + 1;
  const levels = Object.keys(counts).map(Number).sort();
  if (!levels.length) return [];
  const top = levels.find((l) => counts[l] > 1) ?? levels[0];
  const chapters = [];
  blocks.forEach((b, i) => {
    if (b.h && b.h <= top && b.text.length <= 120) chapters.push({ title: b.text, para: offset + i });
  });
  return chapters;
}

// Chapters in plain text: short lines like "CHAPTER IV." or "Part Two".
const CHAPTER_RE =
  /^(chapter|book|part|section|letter|act|scene|canto|stave|volume)\s+([0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|[a-z]+teen|twenty[\w-]*|thirty[\w-]*|the\s+\w+)\b[.:\s—–-]*.{0,80}$|^(prologue|epilogue|preface|introduction|foreword|afterword|conclusion)\b.{0,60}$/i;

export function chaptersFromText(paragraphs) {
  let chapters = [];
  paragraphs.forEach((p, i) => {
    if (p.length <= 90 && CHAPTER_RE.test(p.trim())) chapters.push({ title: p.trim().replace(/[.:]$/, ''), para: i });
  });
  // Many books list their chapters in a contents page first: when a title occurs
  // twice, keep only the later (real) one.
  const key = (c) => c.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const lastIndex = new Map(chapters.map((c, k) => [key(c), k]));
  chapters = chapters.filter((c, k) => lastIndex.get(key(c)) === k);
  return chapters.length >= 2 ? chapters : [];
}

export function textResult(title, paragraphs) {
  return { title, paragraphs, chapters: chaptersFromText(paragraphs) };
}

async function importText(file) {
  return textResult(stripExt(file.name), paragraphsFromPlainText(await file.text()));
}

function domResult(title, root) {
  const blocks = blocksFromDom(root);
  const paragraphs = blocks.map((b) => b.text);
  let chapters = chaptersFromBlocks(blocks);
  if (chapters.length < 2) chapters = chaptersFromText(paragraphs);
  return { title, paragraphs, chapters };
}

async function importHtml(file) {
  const doc = new DOMParser().parseFromString(await file.text(), 'text/html');
  const title = doc.querySelector('title')?.textContent.trim() || stripExt(file.name);
  return domResult(title, doc.body || doc.documentElement);
}

async function importDocx(file) {
  await loadScript(new URL('../vendor/mammoth.browser.min.js', import.meta.url).href);
  const result = await window.mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
  const dom = new DOMParser().parseFromString(result.value, 'text/html');
  return domResult(stripExt(file.name), dom.body);
}

// ---------- PDF ----------
async function loadPdfjs() {
  const pdfjs = await import('../vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
  return pdfjs;
}

async function importPdf(file, onProgress) {
  const pdfjs = await loadPdfjs();
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  let title = stripExt(file.name);
  try {
    const meta = await pdf.getMetadata();
    if (meta?.info?.Title && meta.info.Title.trim().length > 2) title = meta.info.Title.trim();
  } catch {}

  // Collect lines (with the vertical gap above each) across all pages,
  // then rebuild paragraphs from gaps and line lengths.
  const lines = []; // { text, gap, page } ; gap = null at the top of a page
  for (let i = 1; i <= pdf.numPages; i++) {
    onProgress?.(`Reading page ${i} of ${pdf.numPages}…`);
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    let line = '';
    let lineY = null;
    let prevLineY = null;
    const endLine = () => {
      const text = line.replace(/\s+/g, ' ').trim();
      if (text) {
        lines.push({ text, gap: prevLineY === null ? null : Math.abs(prevLineY - lineY), page: i - 1 });
        prevLineY = lineY;
      }
      line = '';
      lineY = null;
    };
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const y = item.transform[5];
      if (lineY !== null && Math.abs(y - lineY) > 2 && line.trim()) endLine();
      if (lineY === null && item.str.trim()) lineY = y;
      line += item.str;
      if (item.hasEOL) endLine();
    }
    endLine();
    page.cleanup();
  }

  // Little or no text layer: this is a scan, so recognize the page images instead.
  const textChars = lines.reduce((n, l) => n + l.text.length, 0);
  if (textChars < 40 * pdf.numPages) {
    if (pdf.numPages > 25 && !confirm(`“${title}” looks like a scanned PDF. Recognizing ${pdf.numPages} pages can take several minutes. Continue?`)) {
      throw new Error('Import cancelled.');
    }
    return ocrPdf(pdf, title, onProgress);
  }

  const median = (arr) => (arr.length ? arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)] : 0);
  const typicalGap = median(lines.map((l) => l.gap).filter((g) => g > 0));
  const lengths = lines.filter((l) => l.text.length > 20).map((l) => l.text.length).sort((a, b) => a - b);
  const typicalLen = lengths.length ? lengths[Math.floor(lengths.length * 0.75)] : 60;
  const ends = /[.!?:"”’)\]]$/;

  const paragraphs = [];
  const paraPage = [];
  let current = '';
  let currentPage = 0;
  const push = () => {
    if (current.trim()) {
      paragraphs.push(current.trim());
      paraPage.push(currentPage);
    }
    current = '';
  };
  let prevText = '';
  for (const { text, gap, page } of lines) {
    if (/^\d{1,4}$/.test(text)) continue; // bare page numbers
    const bigGap = gap !== null && typicalGap > 0 && gap > typicalGap * 1.35;
    const pageTop = gap === null;
    if (bigGap || (pageTop && ends.test(current.trim()) && prevText.length < typicalLen * 0.85)) push();
    if (!current) currentPage = page;
    if (current.endsWith('-') && /^[a-z]/.test(text)) current = current.slice(0, -1) + text;
    else current += (current ? ' ' : '') + text;
    if (text.length < typicalLen * 0.7 && ends.test(text)) push();
    prevText = text;
  }
  push();

  let chapters = await pdfOutlineChapters(pdf, paraPage);
  if (chapters.length < 2) chapters = chaptersFromText(paragraphs);
  return { title, paragraphs, chapters };
}

// The PDF's own table of contents (bookmarks), mapped to paragraphs by page.
async function pdfOutlineChapters(pdf, paraPage) {
  let outline;
  try {
    outline = await pdf.getOutline();
  } catch {
    return [];
  }
  if (!outline?.length) return [];
  const flat = [];
  const visit = (items, depth) => {
    for (const it of items) {
      flat.push({ title: it.title, dest: it.dest, depth });
      if (depth < 1 && it.items?.length) visit(it.items, depth + 1);
    }
  };
  visit(outline, 0);
  // If there are only a few top-level entries (e.g. "Part I", "Part II"), include the next level too.
  const tops = flat.filter((f) => f.depth === 0);
  const use = tops.length >= 4 ? tops : flat;
  const chapters = [];
  for (const f of use) {
    try {
      const dest = typeof f.dest === 'string' ? await pdf.getDestination(f.dest) : f.dest;
      if (!dest) continue;
      const pageIndex = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]);
      const para = paraPage.findIndex((p) => p >= pageIndex);
      if (para >= 0) chapters.push({ title: f.title.trim(), para });
    } catch {}
  }
  return chapters;
}

async function ocrPdf(pdf, title, onProgress) {
  const { recognizeAll } = await import('./ocr.js');
  const renderers = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    renderers.push(async () => {
      const page = await pdf.getPage(i);
      const vp0 = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(3, 2200 / Math.max(vp0.width, vp0.height)) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      page.cleanup();
      return canvas;
    });
  }
  const texts = await recognizeAll(renderers, onProgress);
  return textResult(title, ocrParagraphs(texts));
}

// Join the pages' text, continuing a paragraph across a page break when the
// last line of the page doesn't end a sentence.
function ocrParagraphs(texts) {
  // (Recognition also sometimes breaks a paragraph mid-sentence within a page.)
  const paragraphs = [];
  for (const t of texts) {
    for (const para of paragraphsFromPlainText(t)) {
      if (/^\d{1,4}$/.test(para)) continue; // page numbers
      const last = paragraphs[paragraphs.length - 1];
      if (last && !/[.!?:"”’)\]]$/.test(last) && /^[a-z]/.test(para)) {
        paragraphs[paragraphs.length - 1] = last.endsWith('-') ? last.slice(0, -1) + para : last + ' ' + para;
      } else {
        paragraphs.push(para);
      }
    }
  }
  return paragraphs;
}

// Photos of pages: each image is one page, in the order they were picked.
export async function importImages(files, onProgress) {
  const { recognizeAll } = await import('./ocr.js');
  const texts = await recognizeAll(files, onProgress);
  const paragraphs = ocrParagraphs(texts);
  const title =
    files.length === 1
      ? stripExt(files[0].name)
      : 'Scanned pages, ' + new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return textResult(title, paragraphs);
}

// ---------- ePub ----------
async function importEpub(file, onProgress) {
  await loadScript(new URL('../vendor/jszip.min.js', import.meta.url).href);
  const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
  const read = (p) => zip.file(p)?.async('string');
  const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  const container = await read('META-INF/container.xml');
  if (!container) throw new Error('Not a valid ePub (missing container.xml)');
  const opfPath = xml(container).querySelector('rootfile')?.getAttribute('full-path');
  const opf = xml(await read(opfPath));
  const opfDir = dirOf(opfPath);
  const title = opf.getElementsByTagNameNS('*', 'title')[0]?.textContent.trim() || stripExt(file.name);

  const manifest = {};
  let navHref = null;
  let ncxHref = null;
  for (const item of opf.querySelectorAll('manifest > item')) {
    const href = item.getAttribute('href');
    manifest[item.getAttribute('id')] = href;
    if ((item.getAttribute('properties') || '').split(/\s+/).includes('nav')) navHref = href;
    if (item.getAttribute('media-type') === 'application/x-dtbncx+xml') ncxHref = href;
  }
  const tocId = opf.querySelector('spine')?.getAttribute('toc');
  if (tocId && manifest[tocId]) ncxHref = manifest[tocId];

  const spine = Array.from(opf.querySelectorAll('spine > itemref'), (r) => r.getAttribute('idref'));
  const paragraphs = [];
  const fileStart = {}; // full path -> first paragraph index
  const headingChapters = [];
  let n = 0;
  for (const id of spine) {
    n++;
    const href = manifest[id];
    if (!href) continue;
    onProgress?.(`Reading section ${n} of ${spine.length}…`);
    const path = resolvePath(opfDir, href);
    const html = await read(path);
    if (!html) continue;
    let dom = new DOMParser().parseFromString(html, 'application/xhtml+xml');
    if (dom.querySelector('parsererror')) dom = new DOMParser().parseFromString(html, 'text/html');
    const body = dom.querySelector('body') || dom.documentElement;
    const blocks = blocksFromDom(body);
    fileStart[path] = paragraphs.length;
    const firstHeading = blocks.findIndex((b) => b.h);
    if (firstHeading >= 0 && firstHeading < 4 && blocks[firstHeading].text.length <= 120) {
      headingChapters.push({ title: blocks[firstHeading].text, para: paragraphs.length + firstHeading });
    }
    paragraphs.push(...blocks.map((b) => b.text));
  }

  // Prefer the book's own table of contents.
  let toc = [];
  try {
    if (navHref) {
      const navPath = resolvePath(opfDir, navHref);
      const nav = new DOMParser().parseFromString(await read(navPath), 'application/xhtml+xml');
      const tocNav =
        Array.from(nav.getElementsByTagNameNS('*', 'nav')).find((el) =>
          (el.getAttribute('epub:type') || el.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '').includes('toc')
        ) || nav.getElementsByTagNameNS('*', 'nav')[0];
      for (const a of tocNav?.getElementsByTagNameNS('*', 'a') || []) {
        toc.push({ title: a.textContent.replace(/\s+/g, ' ').trim(), path: resolvePath(dirOf(navPath), a.getAttribute('href') || '') });
      }
    } else if (ncxHref) {
      const ncxPath = resolvePath(opfDir, ncxHref);
      const ncx = xml(await read(ncxPath));
      for (const np of ncx.getElementsByTagNameNS('*', 'navPoint')) {
        const label = np.getElementsByTagNameNS('*', 'text')[0]?.textContent.replace(/\s+/g, ' ').trim();
        const src = np.getElementsByTagNameNS('*', 'content')[0]?.getAttribute('src');
        if (label && src) toc.push({ title: label, path: resolvePath(dirOf(ncxPath), src) });
      }
    }
  } catch {
    toc = [];
  }
  const chapters = [];
  const used = new Set();
  for (const t of toc) {
    const para = fileStart[t.path];
    if (para === undefined || used.has(para) || !t.title) continue;
    used.add(para);
    chapters.push({ title: t.title, para });
  }
  chapters.sort((a, b) => a.para - b.para);

  return {
    title,
    paragraphs,
    chapters: chapters.length >= 2 ? chapters : headingChapters.length >= 2 ? headingChapters : chaptersFromText(paragraphs),
  };
}

function dirOf(path) {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
}

function resolvePath(dir, href) {
  const clean = decodeURIComponent(href.split('#')[0]);
  const parts = [];
  for (const seg of (dir + clean).split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

// ---------- Entry point ----------
export async function importFile(file, onProgress) {
  const name = file.name.toLowerCase();
  const type = file.type;
  if (name.endsWith('.pdf') || type === 'application/pdf') return importPdf(file, onProgress);
  if (name.endsWith('.epub') || type === 'application/epub+zip') return importEpub(file, onProgress);
  if (name.endsWith('.docx')) return importDocx(file);
  if (/\.(html?|xhtml)$/.test(name) || type === 'text/html') return importHtml(file);
  if (IMAGE_RE.test(name) || type.startsWith('image/')) return importImages([file], onProgress);
  if (/\.(txt|md|markdown|text|csv)$/.test(name) || type.startsWith('text/')) return importText(file);
  throw new Error(`Unsupported file type: ${file.name}. Try PDF, ePub, Word (.docx), HTML, text or a photo.`);
}

export const isImage = (file) => IMAGE_RE.test(file.name) || file.type.startsWith('image/');

export const ACCEPT =
  '.pdf,.epub,.docx,.txt,.md,.markdown,.html,.htm,.xhtml,text/*,application/pdf,application/epub+zip,image/*';
