// Web articles. Browsers can't read other websites directly (CORS), so pages
// are fetched through a helper:
//   1. your own helper, if set in Settings (see workers/article-proxy.js), which
//      returns the raw page; the article is then extracted here with Readability;
//   2. otherwise Jina Reader (r.jina.ai), a free public service that returns the
//      article as text. The page address is sent to that service.

import { settings } from './settings.js';
import { blocksFromDom, chaptersFromText } from './importers.js';
import { normalizeWhitespace } from './text.js';

const URL_RE = /https?:\/\/[^\s<>"'“”‘’]+/i;

// A share or paste that is basically just a link (perhaps with a page title).
export function findArticleUrl(text) {
  const m = (text || '').match(URL_RE);
  if (!m) return null;
  const rest = text.replace(m[0], '').trim();
  if (rest.length > 300) return null;
  return m[0].replace(/[).,;:!?]+$/, '');
}

function withTimeout(ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

let readabilityP;
function loadReadability() {
  readabilityP ||= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = new URL('../vendor/readability.js', import.meta.url).href;
    el.onload = resolve;
    el.onerror = () => reject(new Error('Could not load the article reader.'));
    document.head.appendChild(el);
  });
  return readabilityP;
}

// From raw HTML (own helper): extract the main article.
export async function articleFromHtml(html, url) {
  await loadReadability();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = doc.createElement('base');
  base.href = url;
  doc.head?.prepend(base);
  const art = new window.Readability(doc).parse();
  if (!art?.content) throw new Error('Couldn’t find an article on that page.');
  const content = new DOMParser().parseFromString(art.content, 'text/html');
  const blocks = blocksFromDom(content.body);
  // The article's own main heading is a better title than the page's <title>.
  let title = cleanTitle(art.title || '');
  // (Readability turns the article's <h1> into an <h2>, so any leading heading counts.)
  if (blocks[0]?.h && blocks[0].text.length <= 150) {
    title = blocks.shift().text;
  }
  const paragraphs = blocks.map((b) => b.text);
  // Section headings become chapters.
  const heads = blocks.map((b, i) => ({ ...b, i })).filter((b) => b.h && b.h <= 3 && b.text.length <= 120);
  const chapters = heads.length >= 2 ? heads.map((b) => ({ title: b.text, para: b.i })) : chaptersFromText(paragraphs);
  return { title: title || hostTitle(url), paragraphs, chapters };
}

// From Markdown (Jina Reader).
export function articleFromMarkdown(md, title, url) {
  const lines = normalizeWhitespace(md)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links -> text
    .replace(/<[^>]+>/g, '')
    .split('\n');
  const paragraphs = [];
  const chapters = [];
  let buf = '';
  const flush = () => {
    const t = buf.replace(/\s+/g, ' ').trim();
    if (t && !/^[-=*_\s|:]+$/.test(t)) paragraphs.push(t);
    buf = '';
  };
  for (let line of lines) {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      const text = h[2].replace(/[*_`]+/g, '').trim();
      if (text) {
        if (h[1].length <= 3) chapters.push({ title: text, para: paragraphs.length });
        paragraphs.push(text);
      }
      continue;
    }
    if (/^\s*$/.test(line)) {
      flush();
      continue;
    }
    // Setext underline headings (Title\n=====)
    if (/^\s*(=+|-+)\s*$/.test(line) && buf.trim()) {
      const text = buf.trim();
      buf = '';
      chapters.push({ title: text, para: paragraphs.length });
      paragraphs.push(text);
      continue;
    }
    // List items are separate paragraphs.
    const isItem = /^\s*([-*+]|\d+[.)])\s+/.test(line);
    if (isItem) flush();
    line = line
      .replace(/^\s*([-*+]|\d+[.)])\s+/, '') // list markers
      .replace(/^\s*>\s?/, '') // quotes
      .replace(/\|/g, ' ')
      .replace(/(\*\*|__|`)/g, '')
      .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|$|[.,;:!?])/g, '$1$2');
    buf += ' ' + line;
    if (isItem) flush();
  }
  flush();
  // Drop a leading heading that just repeats the title.
  if (paragraphs[0] && title && paragraphs[0].toLowerCase() === title.toLowerCase()) {
    paragraphs.shift();
    for (const c of chapters) c.para--;
  }
  return {
    title: title || hostTitle(url),
    paragraphs,
    chapters: chapters.filter((c) => c.para >= 0).length >= 2 ? chapters.filter((c) => c.para >= 0) : chaptersFromText(paragraphs),
  };
}

// "Story title | Site name" → "Story title"
function cleanTitle(t) {
  const parts = t.trim().split(/\s+[|–—·-]\s+/);
  return parts.length > 1 && parts[0].length >= 8 ? parts[0] : t.trim();
}

function hostTitle(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'Web article';
  }
}

async function viaOwnHelper(helper, url) {
  const t = withTimeout(25000);
  try {
    const sep = helper.includes('?') ? '&' : '?';
    const res = await fetch(`${helper}${sep}url=${encodeURIComponent(url)}`, { signal: t.signal });
    if (!res.ok) throw new Error(`Your article helper answered ${res.status}.`);
    return articleFromHtml(await res.text(), url);
  } finally {
    t.done();
  }
}

async function viaJina(url) {
  const t = withTimeout(40000);
  try {
    const res = await fetch('https://r.jina.ai/' + url, {
      signal: t.signal,
      headers: { Accept: 'application/json', 'X-Return-Format': 'markdown' },
    });
    if (res.status === 429) throw new Error('The free article service is busy. Try again in a minute.');
    if (!res.ok) throw new Error(`The article service couldn’t open that page (error ${res.status}).`);
    const type = res.headers.get('content-type') || '';
    if (type.includes('json')) {
      const { data } = await res.json();
      return articleFromMarkdown(data?.content || '', cleanTitle(data?.title || ''), url);
    }
    // Plain-text answer: "Title: …\nURL Source: …\nMarkdown Content:\n…"
    const text = await res.text();
    const title = (text.match(/^Title:\s*(.*)$/m) || [])[1] || '';
    const body = text.split(/^Markdown Content:\s*$/m)[1] ?? text;
    return articleFromMarkdown(body, cleanTitle(title), url);
  } finally {
    t.done();
  }
}

export async function fetchArticle(url, onProgress) {
  const helper = (settings.get('articleHelper') || '').trim();
  let firstError;
  if (helper) {
    onProgress?.('Fetching the article through your helper…');
    try {
      const a = await viaOwnHelper(helper, url);
      if (a.paragraphs.length) return a;
    } catch (e) {
      firstError = e;
    }
  }
  onProgress?.('Fetching the article…');
  try {
    const a = await viaJina(url);
    if (!a.paragraphs.length) throw new Error('No readable text was found on that page.');
    return a;
  } catch (e) {
    let msg = e.message;
    if (e.name === 'AbortError') msg = 'The page took too long to load. Try again, or copy and paste its text.';
    else if (e instanceof TypeError) msg = 'Couldn’t reach the article service. Check your connection, or copy and paste the text instead.';
    throw new Error(firstError ? `${firstError.message} The public article service didn’t work either: ${msg}` : msg);
  }
}
