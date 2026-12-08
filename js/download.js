// "Download audio": synthesize a book's cloud audio ahead of time and keep it
// on the device, so it plays offline and never costs anything to replay.

import { segmentAudio, isSegmentCached, deleteSegment } from './player.js';

const jobs = new Map(); // docId -> job

const providerFor = (providers, seg) => (seg.d ? providers.d : providers.n);

// Segment index range [k0, k1) covering sentences fromI..toI-1.
export function segmentRange(plan, fromI, toI) {
  const n = plan.segments.length;
  const k0 = Math.max(0, plan.firstSeg[fromI] ?? 0);
  const k1 = toI >= plan.firstSeg.length ? n : Math.max(k0, plan.firstSeg[toI] ?? n);
  return [k0, k1 < 0 ? n : k1];
}

// How much of a range is already on the device.
export async function rangeStatus(plan, providers, k0, k1) {
  let done = 0;
  let doneChars = 0;
  let totalChars = 0;
  const checks = [];
  for (let k = k0; k < k1; k++) {
    const seg = plan.segments[k];
    totalChars += seg.text.length;
    checks.push(isSegmentCached(providerFor(providers, seg), seg.text).then((hit) => {
      if (hit) {
        done++;
        doneChars += seg.text.length;
      }
    }));
  }
  await Promise.all(checks);
  return { done, total: k1 - k0, doneChars, totalChars };
}

export const getJob = (docId) => jobs.get(docId);

export function startJob(docId, { plan, providers, k0, k1, onUpdate }) {
  jobs.get(docId)?.cancel();
  const job = {
    state: 'running', // running | done | error | cancelled
    done: 0,
    total: k1 - k0,
    error: '',
    listeners: new Set(onUpdate ? [onUpdate] : []),
    cancel() {
      if (job.state === 'running') job.state = 'cancelled';
      emit();
    },
  };
  const emit = () => job.listeners.forEach((fn) => fn(job));
  jobs.set(docId, job);

  let next = k0;
  const worker = async () => {
    while (job.state === 'running' && next < k1) {
      const k = next++;
      const seg = plan.segments[k];
      const provider = providerFor(providers, seg);
      for (let attempt = 0; ; attempt++) {
        try {
          await segmentAudio(provider, seg.text, { store: true });
          break;
        } catch (e) {
          if (attempt >= 1 || job.state !== 'running') {
            if (job.state === 'running') {
              job.state = 'error';
              job.error = e.message || String(e);
            }
            emit();
            return;
          }
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
      job.done++;
      emit();
    }
  };
  Promise.all([worker(), worker()]).then(() => {
    if (job.state === 'running') job.state = 'done';
    emit();
  });
  emit();
  return job;
}

export async function deleteRange(plan, providers, k0, k1) {
  const tasks = [];
  for (let k = k0; k < k1; k++) {
    const seg = plan.segments[k];
    tasks.push(deleteSegment(providerFor(providers, seg), seg.text));
  }
  await Promise.all(tasks);
}

// Rough numbers for the confirmation text.
const CHARS_PER_SEC = 15;
export function estimate(engine, model, chars) {
  const sec = chars / CHARS_PER_SEC;
  const bytesPerSec = engine === 'elevenlabs' ? 8000 : 16000; // 64 kbps / ~128 kbps MP3
  let cost = '';
  if (engine === 'openai') {
    const usd =
      model === 'tts-1' ? (chars / 1e6) * 15 :
      model === 'tts-1-hd' ? (chars / 1e6) * 30 :
      (sec / 60) * 0.015; // gpt-4o-mini-tts, approx. per minute of audio
    cost = `about $${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`;
  }
  return { sec, bytes: sec * bytesPerSec, cost };
}
