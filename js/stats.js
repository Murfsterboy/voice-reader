// Listening stats, kept in localStorage on this device.
// Shape: { days: { 'YYYY-MM-DD': { [docId]: { s: seconds, n: sentences, c: characters } } },
//          finished: { [docId]: { at: timestamp, date: 'YYYY-MM-DD', title } },
//          titles: { [docId]: title } }

const KEY = 'voice-reader-stats';

export function dayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const parseDay = (k) => {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const shiftDay = (k, n) => {
  const d = parseDay(k);
  d.setDate(d.getDate() + n);
  return dayKey(d);
};

export function emptyStats() {
  return { days: {}, finished: {}, titles: {} };
}

export function loadStats() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && typeof s === 'object') return { ...emptyStats(), ...s };
  } catch {}
  return emptyStats();
}

export function saveStats(s) {
  localStorage.setItem(KEY, JSON.stringify(s));
}

// Add listening progress for a document today.
export function addListening(id, title, { sec = 0, sentences = 0, chars = 0 }) {
  const s = loadStats();
  const day = (s.days[dayKey()] ||= {});
  const e = (day[id] ||= { s: 0, n: 0, c: 0 });
  e.s = Math.round((e.s + sec) * 10) / 10;
  e.n += sentences;
  e.c += chars;
  s.titles[id] = title;
  saveStats(s);
}

export function markFinished(id, title) {
  const s = loadStats();
  const now = new Date();
  s.finished[id] = { at: now.getTime(), date: dayKey(now), title };
  s.titles[id] = title;
  saveStats(s);
}

export const isFinished = (id) => !!loadStats().finished[id];

// Merge b into a copy of a: per day and document take the larger numbers; finished is a union.
export function mergeStats(a, b) {
  const out = { ...emptyStats(), ...JSON.parse(JSON.stringify(a || {})) };
  for (const [date, docs] of Object.entries(b?.days || {})) {
    const day = (out.days[date] ||= {});
    for (const [id, e] of Object.entries(docs || {})) {
      const m = (day[id] ||= { s: 0, n: 0, c: 0 });
      m.s = Math.max(m.s, +e.s || 0);
      m.n = Math.max(m.n, +e.n || 0);
      m.c = Math.max(m.c, +e.c || 0);
    }
  }
  for (const [id, f] of Object.entries(b?.finished || {})) {
    if (!out.finished[id] || (f.at || 0) > out.finished[id].at) out.finished[id] = f;
  }
  Object.assign(out.titles, b?.titles || {}, out.titles);
  return out;
}

export function fmtTime(sec) {
  const m = Math.round(sec / 60);
  if (m < 1) return '<1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

const dayTotal = (docs) => Object.values(docs || {}).reduce((n, e) => n + (e.s || 0), 0);

export function summarize(s = loadStats(), now = new Date()) {
  const today = dayKey(now);
  const totals = {};
  for (const [date, docs] of Object.entries(s.days)) totals[date] = dayTotal(docs);

  const week = [];
  for (let i = 6; i >= 0; i--) {
    const k = shiftDay(today, -i);
    week.push({ key: k, sec: totals[k] || 0, label: parseDay(k).toLocaleDateString(undefined, { weekday: 'short' }), today: i === 0 });
  }

  const active = Object.keys(totals).filter((k) => totals[k] >= 60).sort();
  const set = new Set(active);
  let current = 0;
  let k = set.has(today) ? today : shiftDay(today, -1);
  while (set.has(k)) {
    current++;
    k = shiftDay(k, -1);
  }
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of active) {
    run = prev && shiftDay(prev, 1) === d ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }

  const perBook = {};
  let sentences = 0;
  for (const docs of Object.values(s.days)) {
    for (const [id, e] of Object.entries(docs)) {
      perBook[id] = (perBook[id] || 0) + (e.s || 0);
      sentences += e.n || 0;
    }
  }
  const finished = Object.entries(s.finished)
    .map(([id, f]) => ({ id, title: f.title || s.titles[id] || 'Untitled', date: f.date, at: f.at || 0 }))
    .sort((a, b) => b.at - a.at);
  const top = Object.entries(perBook)
    .filter(([, sec]) => sec > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([id, sec]) => ({ id, title: s.titles[id] || 'Untitled', sec }));

  return {
    today: totals[today] || 0,
    week,
    weekTotal: week.reduce((n, d) => n + d.sec, 0),
    current,
    longest,
    total: Object.values(totals).reduce((n, v) => n + v, 0),
    sentences,
    finishedCount: finished.length,
    recentFinished: finished.slice(0, 5),
    top,
  };
}
