// Turn files into { title, paragraphs[] }. Heavy libraries load only when needed.

import { paragraphsFromPlainText, normalizeWhitespace } from './text.js';

const BLOCK_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE', 'DT', 'DD',
  'FIGCAPTION', 'TD', 'TH', 'CAPTION',
]);
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'NAV', 'HEAD', 'TEMPLATE']);

function stripExt(name) {
  return name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim() || 'Untitled';
}

let scriptPromises = {};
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

// Extract readable paragraphs from an HTML/XHTML document.
export function paragraphsFromDom(root) {
  const out = [];
  let buffer = '';
  const flush = () => {
    const t = normalizeWhitespace(buffer).replace(/\n/g, ' ').trim();
    if (t) out.push(t);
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
    const isBlock = BLOCK_TAGS.has(tag) || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE';
    if (isBlock) flush();
    for (const child of node.childNodes) walk(child);
    if (isBlock) flush();
  };
  walk(root);
  flush();
  return out;
}

async function importText(file) {
  return { title: stripExt(file.name), paragraphs: paragraphsFromPlainText(await file.text()) };
}

async function importHtml(file) {
  const doc = new DOMParser().parseFromString(await file.text(), 'text/html');
  const title = doc.querySelector('title')?.textContent.trim() || stripExt(file.name);
  return { title, paragraphs: paragraphsFromDom(doc.body || doc.documentElement) };
}

async function importPdf(file, onProgress) {
  const pdfjs = await import('../vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  let title = stripExt(file.name);
  try {
    const meta = await pdf.getMetadata();
    if (meta?.info?.Title && meta.info.Title.trim().length > 2) title = meta.info.Title.trim();
  } catch {}

  // Collect lines (with the vertical gap above each) across all pages,
  // then rebuild paragraphs from gaps and line lengths.
  const lines = []; // { text, gap } ; gap = null at the top of a page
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
        lines.push({ text, gap: prevLineY === null ? null : Math.abs(prevLineY - lineY) });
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

  const median = (arr) => (arr.length ? arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)] : 0);
  const typicalGap = median(lines.map((l) => l.gap).filter((g) => g > 0));
  const lengths = lines.filter((l) => l.text.length > 20).map((l) => l.text.length).sort((a, b) => a - b);
  const typicalLen = lengths.length ? lengths[Math.floor(lengths.length * 0.75)] : 60;
  const ends = /[.!?:"”’)\]]$/;

  const paragraphs = [];
  let current = '';
  const push = () => {
    if (current.trim()) paragraphs.push(current.trim());
    current = '';
  };
  let prevText = '';
  for (const { text, gap } of lines) {
    if (/^\d{1,4}$/.test(text)) continue; // bare page numbers
    const bigGap = gap !== null && typicalGap > 0 && gap > typicalGap * 1.35;
    const pageTop = gap === null;
    if (bigGap || (pageTop && ends.test(current.trim()) && prevText.length < typicalLen * 0.85)) push();
    if (current.endsWith('-') && /^[a-z]/.test(text)) current = current.slice(0, -1) + text;
    else current += (current ? ' ' : '') + text;
    if (text.length < typicalLen * 0.7 && ends.test(text)) push();
    prevText = text;
  }
  push();
  return { title, paragraphs };
}

async function importEpub(file, onProgress) {
  await loadScript(new URL('../vendor/jszip.min.js', import.meta.url).href);
  const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
  const read = (p) => zip.file(p)?.async('string');
  const container = await read('META-INF/container.xml');
  if (!container) throw new Error('Not a valid ePub (missing container.xml)');
  const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  const opfPath = xml(container).querySelector('rootfile')?.getAttribute('full-path');
  const opf = xml(await read(opfPath));
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const title =
    opf.getElementsByTagNameNS('*', 'title')[0]?.textContent.trim() || stripExt(file.name);
  const manifest = {};
  for (const item of opf.querySelectorAll('manifest > item')) {
    manifest[item.getAttribute('id')] = item.getAttribute('href');
  }
  const spine = Array.from(opf.querySelectorAll('spine > itemref'), (r) => r.getAttribute('idref'));
  const paragraphs = [];
  let n = 0;
  for (const id of spine) {
    n++;
    const href = manifest[id];
    if (!href) continue;
    onProgress?.(`Reading section ${n} of ${spine.length}…`);
    const path = decodeURIComponent(normalizePath(base + href));
    const html = await read(path);
    if (!html) continue;
    let dom = new DOMParser().parseFromString(html, 'application/xhtml+xml');
    if (dom.querySelector('parsererror')) dom = new DOMParser().parseFromString(html, 'text/html');
    const body = dom.querySelector('body') || dom.documentElement;
    paragraphs.push(...paragraphsFromDom(body));
  }
  return { title, paragraphs };
}

function normalizePath(p) {
  const parts = [];
  for (const seg of p.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

async function importDocx(file) {
  await loadScript(new URL('../vendor/mammoth.browser.min.js', import.meta.url).href);
  const result = await window.mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
  const dom = new DOMParser().parseFromString(result.value, 'text/html');
  return { title: stripExt(file.name), paragraphs: paragraphsFromDom(dom.body) };
}

export async function importFile(file, onProgress) {
  const name = file.name.toLowerCase();
  const type = file.type;
  if (name.endsWith('.pdf') || type === 'application/pdf') return importPdf(file, onProgress);
  if (name.endsWith('.epub') || type === 'application/epub+zip') return importEpub(file, onProgress);
  if (name.endsWith('.docx')) return importDocx(file);
  if (/\.(html?|xhtml)$/.test(name) || type === 'text/html') return importHtml(file);
  if (/\.(txt|md|markdown|text|rtf|csv)$/.test(name) || type.startsWith('text/')) return importText(file);
  throw new Error(`Unsupported file type: ${file.name}. Try PDF, ePub, Word (.docx), HTML or text.`);
}

export const ACCEPT = '.pdf,.epub,.docx,.txt,.md,.markdown,.html,.htm,.xhtml,text/*,application/pdf,application/epub+zip';
