// Splits a document into the audio "segments" cloud voices synthesize.
// Segments are deterministic for a given document and voice settings, so audio
// downloaded ahead of time is exactly what playback asks for later.
//
// With dialogue voices on, quoted speech becomes its own pieces so it can be
// read by a second voice: “Come in,” she said. → [“Come in,”] [she said.]

import { speakable } from './text.js';

export const SEGMENT_MAX = 600; // characters per request: quick to start, cheap to retry

const isWord = (c) => !!c && /[\p{L}\p{N}]/u.test(c);

// Pieces: [{ i, start, end, d }] — a slice of sentence i, d = dialogue.
// Quote state carries across sentences in a paragraph and resets at each new one.
export function buildPieces(sentences, dialogue = false) {
  const pieces = [];
  let inQuote = false;
  let open = null;
  let lastP = -1;
  sentences.forEach((s, i) => {
    const t = s.t;
    if (s.p !== lastP) {
      inQuote = false;
      lastP = s.p;
    }
    if (!dialogue) {
      pieces.push({ i, start: 0, end: t.length, d: false });
      return;
    }
    let runStart = 0;
    const cut = (end, d) => {
      if (t.slice(runStart, end).trim()) pieces.push({ i, start: runStart, end, d });
      runStart = end;
    };
    for (let k = 0; k < t.length; k++) {
      const c = t[k];
      const prev = t[k - 1];
      const next = t[k + 1];
      if (!inQuote) {
        // ‘ and ' only open a quote at a word start; inside words they're apostrophes.
        if (
          c === '“' ||
          ((c === '"' || c === '‘') && !isWord(prev)) ||
          (c === "'" && !isWord(prev) && next && !/\s/.test(next))
        ) {
          cut(k, false);
          inQuote = true;
          open = c;
        }
      } else if (
        (open === '“' && c === '”') ||
        (open === '"' && c === '"') ||
        (open === '‘' && c === '’' && !isWord(next)) ||
        (open === "'" && c === "'" && !isWord(next))
      ) {
        cut(k + 1, true);
        inQuote = false;
      }
    }
    cut(t.length, inQuote);
  });
  return pieces;
}

// Segments: [{ d, text, pieces: [{ i, off, end }] }] where off/end are character
// offsets of that piece inside segment.text. firstSeg[i] = segment holding the
// start of sentence i (or the next readable sentence).
export function buildSegments(sentences, { dialogue = false, chapters = [], max = SEGMENT_MAX } = {}) {
  const pieces = buildPieces(sentences, dialogue);
  const chapterStarts = new Set(chapters.map((c) => c.i));
  const segments = [];
  let cur = null;
  for (const pc of pieces) {
    const text = speakable(sentences[pc.i].t.slice(pc.start, pc.end));
    if (!text) continue;
    const startsChapter = pc.start === 0 && chapterStarts.has(pc.i);
    if (!cur || cur.d !== pc.d || startsChapter || cur.text.length + 1 + text.length > max) {
      cur = { d: pc.d, text: '', pieces: [] };
      segments.push(cur);
    }
    const off = cur.text ? cur.text.length + 1 : 0;
    cur.text = cur.text ? `${cur.text} ${text}` : text;
    cur.pieces.push({ i: pc.i, off, end: cur.text.length });
  }
  const firstSeg = new Array(sentences.length).fill(-1);
  segments.forEach((sg, k) => sg.pieces.forEach((p) => firstSeg[p.i] < 0 && (firstSeg[p.i] = k)));
  for (let i = sentences.length - 2; i >= 0; i--) if (firstSeg[i] < 0) firstSeg[i] = firstSeg[i + 1];
  return { segments, firstSeg };
}

// Group pieces by sentence, for the device-voice player.
export function piecesBySentence(sentences, dialogue) {
  const by = sentences.map(() => []);
  for (const p of buildPieces(sentences, dialogue)) by[p.i].push(p);
  return by;
}
