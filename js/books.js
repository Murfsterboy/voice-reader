// Free public-domain books. Searches Project Gutenberg's catalogue (via Gutendex)
// and falls back to the Internet Archive's Gutenberg collection if a site
// refuses requests from the browser.

import { paragraphsFromPlainText } from './text.js';
import { textResult } from './importers.js';

const TIMEOUT = 20000;

async function getJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function getText(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT * 3);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

function authorName(name) {
  // Gutenberg lists "Austen, Jane" — show "Jane Austen".
  if (!name) return '';
  const m = name.match(/^([^,]+),\s*([^,(]+)/);
  return m ? `${m[2].trim()} ${m[1].trim()}` : name;
}

// ---------- Gutendex / Project Gutenberg ----------
async function searchGutendex(query) {
  const q = new URLSearchParams({ languages: 'en' });
  if (query) q.set('search', query);
  const data = await getJson(`https://gutendex.com/books/?${q}`);
  return data.results
    .map((b) => {
      const formats = b.formats || {};
      const textUrl =
        formats['text/plain; charset=utf-8'] || formats['text/plain; charset=us-ascii'] || formats['text/plain'] ||
        Object.entries(formats).find(([k]) => k.startsWith('text/plain'))?.[1];
      return {
        source: 'gutenberg',
        id: b.id,
        title: b.title,
        author: b.authors?.map((a) => authorName(a.name)).join(', ') || 'Unknown',
        downloads: b.download_count,
        textUrl,
        pageUrl: `https://www.gutenberg.org/ebooks/${b.id}`,
      };
    })
    .filter((b) => b.textUrl);
}

// ---------- Internet Archive ----------
async function searchArchive(query) {
  const clean = (query || '').replace(/[^\w\s'-]/g, ' ').trim();
  const q = clean
    ? `collection:gutenberg AND (title:(${clean}) OR creator:(${clean}))`
    : 'collection:gutenberg';
  const params = new URLSearchParams({ q, rows: '32', output: 'json' });
  for (const f of ['identifier', 'title', 'creator', 'downloads']) params.append('fl[]', f);
  params.append('sort[]', 'downloads desc');
  const data = await getJson(`https://archive.org/advancedsearch.php?${params}`);
  return data.response.docs.map((d) => ({
    source: 'archive',
    id: d.identifier,
    title: d.title,
    author: authorName(Array.isArray(d.creator) ? d.creator[0] : d.creator) || 'Unknown',
    downloads: d.downloads,
    pageUrl: `https://archive.org/details/${d.identifier}`,
  }));
}

async function archiveTextUrl(identifier) {
  const meta = await getJson(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
  const files = (meta.files || []).filter((f) => /\.txt$/i.test(f.name) && !/_meta|_files|license/i.test(f.name));
  // Prefer UTF-8 versions ("-0.txt"), then the largest.
  files.sort((a, b) => (/-0\.txt$/.test(b.name) - /-0\.txt$/.test(a.name)) || (+b.size || 0) - (+a.size || 0));
  if (!files.length) throw new Error('No text version of this book on the Internet Archive.');
  return `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(files[0].name)}`;
}

// ---------- Public API ----------
export async function searchBooks(query) {
  try {
    return { results: await searchGutendex(query), source: 'Project Gutenberg' };
  } catch (e1) {
    try {
      return { results: await searchArchive(query), source: 'Internet Archive' };
    } catch (e2) {
      throw new Error('Couldn’t reach the free book catalogues. Check your internet connection and try again.');
    }
  }
}

export async function downloadBook(book, onProgress) {
  let text;
  const errors = [];
  if (book.source === 'gutenberg') {
    onProgress?.('Downloading from Project Gutenberg…');
    try {
      text = await getText(book.textUrl);
    } catch (e) {
      errors.push(e);
      // The site may block browser downloads; find the same book on the Internet Archive.
      onProgress?.('Trying the Internet Archive…');
      try {
        const lastName = book.author.split(/[ ,]/).filter(Boolean).pop() || '';
        const hits = await searchArchive(`${book.title.split(/[:;]/)[0]} ${lastName}`);
        if (!hits.length) throw new Error('Not found on the Internet Archive');
        text = await getText(await archiveTextUrl(hits[0].id));
      } catch (e2) {
        errors.push(e2);
      }
    }
  } else {
    onProgress?.('Downloading from the Internet Archive…');
    try {
      text = await getText(await archiveTextUrl(book.id));
    } catch (e) {
      errors.push(e);
    }
  }
  if (!text) {
    const err = new Error('This book couldn’t be downloaded inside the app. Use “Get the file” to download it, then import it.');
    err.pageUrl = book.pageUrl;
    throw err;
  }
  onProgress?.('Preparing the book…');
  const body = stripGutenbergBoilerplate(text);
  const paragraphs = paragraphsFromPlainText(body);
  return textResult(book.title, paragraphs);
}

// Remove Project Gutenberg's licence header and footer.
export function stripGutenbergBoilerplate(text) {
  let t = text.replace(/^﻿/, '');
  const start = t.search(/\*\*\*\s*START OF (THE|THIS) PROJECT GUTENBERG E-?BOOK[^*]*\*\*\*/i);
  if (start >= 0) t = t.slice(t.indexOf('***', start + 3) + 3);
  else {
    const old = t.search(/\*END\*THE SMALL PRINT!.*\n/i);
    if (old >= 0) t = t.slice(t.indexOf('\n', old) + 1);
  }
  const end = t.search(/\*\*\*\s*END OF (THE|THIS) PROJECT GUTENBERG E-?BOOK|End of (the )?Project Gutenberg'?s?\b/i);
  if (end >= 0) t = t.slice(0, end);
  // "Produced by …" credits at the very start.
  t = t.replace(/^\s*(Produced|Transcribed|E-text prepared) by[\s\S]*?\n\s*\n/i, '');
  return t.trim();
}
