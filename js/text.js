// Turns raw text into paragraphs of speakable sentences.

const MAX_SENTENCE = 280; // long sentences are split so highlighting and browser TTS stay reliable

const segmenter =
  typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'sentence' })
    : null;

function splitSentences(paragraph) {
  let parts;
  if (segmenter) {
    parts = Array.from(segmenter.segment(paragraph), (s) => s.segment);
  } else {
    parts = paragraph.match(/[^.!?]+[.!?]+["'”’)\]]*\s*|[^.!?]+$/g) || [paragraph];
  }
  const out = [];
  for (const p of parts) {
    const t = p.trim();
    if (!t) continue;
    if (t.length <= MAX_SENTENCE) out.push(t);
    else out.push(...splitLong(t));
  }
  return out;
}

// Break an over-long sentence at clause punctuation, then at spaces.
function splitLong(text) {
  const out = [];
  let rest = text;
  while (rest.length > MAX_SENTENCE) {
    const window = rest.slice(0, MAX_SENTENCE);
    let cut = Math.max(
      window.lastIndexOf('; '),
      window.lastIndexOf(': '),
      window.lastIndexOf(', '),
      window.lastIndexOf(' — '),
      window.lastIndexOf(' – ')
    );
    if (cut < MAX_SENTENCE * 0.4) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = MAX_SENTENCE - 1;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function normalizeWhitespace(s) {
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/­/g, '') // soft hyphens
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n');
}

// Plain text: blank lines separate paragraphs; single newlines are soft wraps
// unless the text has no blank lines at all, in which case each line is a paragraph.
export function paragraphsFromPlainText(raw) {
  const text = normalizeWhitespace(raw).trim();
  if (!text) return [];
  const hasBlankLines = /\n\s*\n/.test(text);
  const blocks = hasBlankLines ? text.split(/\n\s*\n+/) : text.split('\n');
  return blocks.map((b) => b.replace(/-\n(?=[a-z])/g, '').replace(/\n/g, ' ').trim()).filter(Boolean);
}

// Build the stored representation: a flat list of sentences, each tagged with its paragraph.
export function buildSentences(paragraphs) {
  const sentences = [];
  paragraphs.forEach((para, p) => {
    for (const t of splitSentences(para)) sentences.push({ t, p });
  });
  return sentences;
}

// Strip things that sound bad when read aloud.
export function speakable(text) {
  return text
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/[*_#`~^|<>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
