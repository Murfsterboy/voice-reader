// Optional private helper for Voice Reader's web articles: a Cloudflare Worker
// that fetches a page for the app, so page addresses aren't sent to a public
// service. Free tier is plenty for personal use.
//
// Set up (about 5 minutes, see README "Your own article helper"):
//   1. dash.cloudflare.com → Workers & Pages → Create → Worker → paste this file → Deploy.
//   2. Settings → Variables: add ALLOWED_ORIGIN = https://<you>.github.io  (your app's origin)
//   3. Copy the worker URL (https://….workers.dev) into Voice Reader → Settings → Web articles.

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      Vary: 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    // Only your own app may use this helper.
    if (!allowed.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });

    const target = new URL(request.url).searchParams.get('url');
    let url;
    try {
      url = new URL(target);
    } catch {
      return new Response('Missing or invalid ?url=', { status: 400, headers: cors });
    }
    if (!/^https?:$/.test(url.protocol)) return new Response('Only http(s) pages', { status: 400, headers: cors });

    const res = await fetch(url.toString(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
    });
    const type = res.headers.get('content-type') || '';
    if (!type.includes('html') && !type.includes('xml') && !type.startsWith('text/')) {
      return new Response('Not a web page', { status: 415, headers: cors });
    }
    const body = await res.text();
    if (body.length > 5_000_000) return new Response('Page too large', { status: 413, headers: cors });
    return new Response(body, {
      status: res.status,
      headers: { ...cors, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  },
};
