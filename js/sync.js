// Google Drive sync. The library, reading positions, bookmarks, notes and stats
// are stored as one compressed file in the app's hidden Drive folder
// ("appDataFolder"), which only this app can see. API keys and downloaded audio
// are never uploaded.
//
// Each sync: download the Drive copy → merge it into this device (backup.js
// rules) → upload the merged result. Requires a Google OAuth client ID (see README).

import { settings } from './settings.js';
import { buildBackup, restoreBackup } from './backup.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const FILE = 'voice-reader-sync.json.gz';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

let token = null;
let tokenExp = 0;
let client = null;
let clientFor = '';
let gisP = null;

export const hasToken = () => !!token && Date.now() < tokenExp;
export const isConfigured = () => !!(settings.get('driveClientId') || '').trim();

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  gisP ||= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = 'https://accounts.google.com/gsi/client';
    el.onload = resolve;
    el.onerror = () => {
      gisP = null;
      reject(new Error('Couldn’t load Google sign-in. Check your connection.'));
    };
    document.head.appendChild(el);
  });
  return gisP;
}

// Must be called from a tap (it may open Google's sign-in pop-up).
export async function connect({ prompt = '' } = {}) {
  const id = (settings.get('driveClientId') || '').trim();
  if (!id) throw new Error('Add your Google client ID first (see the README).');
  await loadGis();
  if (!client || clientFor !== id) {
    client = window.google.accounts.oauth2.initTokenClient({ client_id: id, scope: SCOPE, callback: () => {} });
    clientFor = id;
  }
  return new Promise((resolve, reject) => {
    client.callback = (resp) => {
      if (resp.error) return reject(new Error(resp.error === 'access_denied' ? 'Google access was not allowed.' : `Google sign-in failed: ${resp.error}`));
      token = resp.access_token;
      tokenExp = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
      settings.set({ driveConnected: true });
      resolve();
    };
    client.error_callback = (err) => reject(new Error(err?.type === 'popup_closed' ? 'Google sign-in was closed.' : 'Google sign-in was blocked. Tap Sync again.'));
    try {
      client.requestAccessToken({ prompt });
    } catch (e) {
      reject(e);
    }
  });
}

export function disconnect() {
  if (token && window.google?.accounts?.oauth2?.revoke) window.google.accounts.oauth2.revoke(token, () => {});
  token = null;
  tokenExp = 0;
  settings.set({ driveConnected: false, lastSync: 0 });
}

async function api(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  if (res.status === 401) {
    token = null;
    throw new Error('Your Google sign-in expired. Tap Sync to reconnect.');
  }
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = (await res.json()).error?.message || msg;
    } catch {}
    throw new Error(`Google Drive error ${res.status}: ${msg}`);
  }
  return res;
}

async function gzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).blob();
}
async function gunzip(buf) {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

async function findFile() {
  const q = encodeURIComponent(`name='${FILE}' and trashed=false`);
  const res = await api(`${API}/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime,size)&orderBy=modifiedTime desc`);
  const { files } = await res.json();
  return files?.[0] || null;
}

async function upload(blob, fileId) {
  // Resumable upload: works for any size.
  const meta = fileId ? {} : { name: FILE, parents: ['appDataFolder'], mimeType: 'application/gzip' };
  const start = await api(
    fileId ? `${UPLOAD}/files/${fileId}?uploadType=resumable` : `${UPLOAD}/files?uploadType=resumable`,
    {
      method: fileId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/gzip' },
      body: JSON.stringify(meta),
    }
  );
  const location = start.headers.get('Location');
  if (!location) throw new Error('Google Drive didn’t accept the upload. Try again.');
  await api(location, { method: 'PUT', headers: { 'Content-Type': 'application/gzip' }, body: blob });
}

let running = null;
// Returns { added, updated, removed, uploadedBytes }.
export function syncNow({ interactive = false, beforeUpload } = {}) {
  if (running) return running;
  running = (async () => {
    if (!hasToken()) {
      if (!interactive) throw new Error('Tap Sync to connect to Google Drive.');
      await connect();
    }
    const file = await findFile();
    let result = { added: 0, updated: 0, removed: 0 };
    if (file) {
      const res = await api(`${API}/files/${file.id}?alt=media`);
      const remote = JSON.parse(await gunzip(await res.arrayBuffer()));
      result = await restoreBackup(remote, { applySettings: false });
    }
    await beforeUpload?.();
    const blob = await gzip(JSON.stringify(await buildBackup({ includeKeys: false })));
    await upload(blob, file?.id);
    settings.set({ lastSync: Date.now() });
    return { ...result, uploadedBytes: blob.size };
  })().finally(() => {
    running = null;
  });
  return running;
}
