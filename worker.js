// Cloudflare Worker — allowlisted CORS proxy + Discover hide-list sync.
//
// Bindings (unchanged):
//   KV namespace variable: ROLEPLAY_KV
//   Secret: KV_SECRET
//
// KV_SECRET must be a new value. The old secret "aly-hidden-2026" was
// hardcoded in public client JS and is rejected here even if it is still
// set. Rotate it in Cloudflare before relying on sync.
//
//   GET  ?kv=hidden     read the hide list (public; ids are not a secret)
//   POST ?kv=hidden     replace the hide list (requires header X-KV-Token)
//   GET  ?url=<https>   proxy an allowlisted URL only
//   POST ?url=<NVIDIA_CHAT_URL>   stream one chat request to NVIDIA, that exact
//                       address only. The caller's key is passed along in the
//                       Authorization header and is never logged or stored.
//   GET    ?kv=gpu      "My GPU": the rented GPU's address + key, encrypted on
//                       the owner's PC (AES-GCM, pairing code). 404 = GPU off.
//   POST   ?kv=gpu      store it (header X-GPU-Token = secret GPU_WRITE_TOKEN)
//   DELETE ?kv=gpu      expire it (X-GPU-Token, or X-GPU-Revoke = the rental's
//                       revoke token, which the GPU holds for its auto-stop)
//   The Worker never sees the address or key in clear text. Optional secret
//   GPU_WRITE_TOKEN; without it the POST answers 503 and nothing else changes.

const LEAKED_KV_SECRET = 'aly-hidden-2026';
const MAX_KV_IDS = 5000;
const MAX_KV_BODY = 100000;
const HIDDEN_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,180}$/;

// Hosts the static app actually fetches. Path prefixes stop the worker
// from becoming a general CORS proxy for the rest of those sites.
const PROXY_RULES = [
  { host: 'api.chub.ai', prefixes: ['/search', '/api/characters/'] },
  { host: 'avatars.charhub.io', prefixes: ['/avatars/'] },
  { host: 'janitorai.com', prefixes: ['/hampter/characters'] },
  { host: 'www.janitorai.com', prefixes: ['/hampter/characters'] },
  { host: 'ella.janitorai.com', prefixes: ['/bot-avatars/'] },
  { host: 'itunes.apple.com', prefixes: ['/search'] },
];

// NVIDIA's API sends no CORS headers, so the browser cannot call it directly.
const NVIDIA_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const MAX_CHAT_BODY = 4000000;

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-KV-Token',
    'X-Content-Type-Options': 'nosniff',
  };
}

function text(body, status, cors, contentType) {
  const headers = { ...cors };
  if (contentType) headers['Content-Type'] = contentType;
  return new Response(body, { status, headers });
}

function authorized(request, env) {
  const token = request.headers.get('X-KV-Token') || '';
  const secret = typeof env.KV_SECRET === 'string' ? env.KV_SECRET : '';
  if (!secret || !token) return false;
  if (secret === LEAKED_KV_SECRET || token === LEAKED_KV_SECRET) return false;
  if (token.length !== secret.length) return false;
  let mismatch = 0;
  for (let i = 0; i < token.length; i++) mismatch |= token.charCodeAt(i) ^ secret.charCodeAt(i);
  return mismatch === 0;
}

function pathAllowed(pathname, prefixes) {
  return prefixes.some(prefix => {
    if (prefix.endsWith('/')) return pathname.startsWith(prefix);
    return pathname === prefix || pathname.startsWith(prefix + '/');
  });
}

function allowedProxyUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return null;
  if (host.includes(':') || host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  const rule = PROXY_RULES.find(entry => entry.host === host);
  if (!rule || !pathAllowed(url.pathname, rule.prefixes)) return null;
  return url;
}

function upstreamHeaders(url) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/json, image/*, */*',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  if (url.hostname === 'api.chub.ai') {
    headers.Referer = 'https://chub.ai/';
    headers.Origin = 'https://chub.ai';
  } else if (url.hostname.endsWith('janitorai.com')) {
    headers.Referer = 'https://janitorai.com/';
    headers.Origin = 'https://janitorai.com';
  }
  return headers;
}

function sanitizeHiddenIds(value) {
  if (!Array.isArray(value)) return null;
  const ids = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !HIDDEN_ID.test(item) || seen.has(item)) continue;
    seen.add(item);
    ids.push(item);
    if (ids.length > MAX_KV_IDS) return null;
  }
  return ids;
}

async function readHidden(env) {
  const raw = await env.ROLEPLAY_KV.get('hidden-bots');
  if (!raw) return [];
  try {
    return sanitizeHiddenIds(JSON.parse(raw)) || [];
  } catch {
    return [];
  }
}

async function proxy(target, cors) {
  let current = target;
  for (let hop = 0; hop < 3; hop++) {
    const response = await fetch(current.href, {
      method: 'GET',
      redirect: 'manual',
      headers: upstreamHeaders(current),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('Location');
      if (!location) return text('Proxy error', 502, cors, 'text/plain; charset=utf-8');
      const next = allowedProxyUrl(new URL(location, current).href);
      if (!next) return text('Redirect blocked', 403, cors, 'text/plain; charset=utf-8');
      current = next;
      continue;
    }
    const headers = new Headers(cors);
    const type = response.headers.get('Content-Type');
    if (type) headers.set('Content-Type', type);
    headers.set('Cache-Control', 'no-store');
    return new Response(response.body, { status: response.status, headers });
  }
  return text('Too many redirects', 502, cors, 'text/plain; charset=utf-8');
}

async function nvidiaChat(request, cors) {
  const plain = 'text/plain; charset=utf-8';
  const authorization = request.headers.get('Authorization') || '';
  if (!/^Bearer \S+$/.test(authorization)) return text('Missing API key', 401, cors, plain);
  if (Number(request.headers.get('Content-Length') || '0') > MAX_CHAT_BODY) return text('Payload too large', 413, cors, plain);
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_CHAT_BODY) return text('Payload too large', 413, cors, plain);

  const response = await fetch(NVIDIA_CHAT_URL, {
    method: 'POST',
    redirect: 'manual', // the key must not follow a redirect to another host
    headers: {
      'Authorization': authorization,
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream, application/json',
    },
    body,
  });
  if (response.status >= 300 && response.status < 400) return text('Redirect blocked', 502, cors, plain);

  const headers = new Headers(cors);
  headers.set('Content-Type', response.headers.get('Content-Type') || 'application/json');
  headers.set('Cache-Control', 'no-store, no-transform');
  // Hand the stream straight back so the reply types out live.
  return new Response(response.body, { status: response.status, headers });
}

// ── My GPU ──────────────────────────────────────────────────────────────
const GPU_KEY = 'gpu-endpoint';
const MAX_GPU_BODY = 8000;
const B64URL = /^[A-Za-z0-9_-]+$/;
const HEX64 = /^[0-9a-f]{64}$/;

function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function sha256hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function gpuWriter(request, env) {
  const secret = typeof env.GPU_WRITE_TOKEN === 'string' ? env.GPU_WRITE_TOKEN : '';
  return secret.length >= 32 && sameString(request.headers.get('X-GPU-Token') || '', secret);
}

async function readGpu(env) {
  const raw = await env.ROLEPLAY_KV.get(GPU_KEY);
  if (!raw) return null;
  try {
    const record = JSON.parse(raw);
    if (!record || !(Number(record.exp) > Date.now() / 1000)) return null;
    return record;
  } catch {
    return null;
  }
}

async function gpuEndpoint(request, env, cors) {
  const plain = 'text/plain; charset=utf-8';
  const noStore = { ...cors, 'Cache-Control': 'no-store' };
  if (!env.ROLEPLAY_KV) return text('KV not bound', 503, cors, plain);

  if (request.method === 'GET') {
    const record = await readGpu(env);
    if (!record) return text(JSON.stringify({ off: true }), 404, noStore, 'application/json; charset=utf-8');
    const { v, iv, ct, exp } = record;
    return text(JSON.stringify({ v, iv, ct, exp }), 200, noStore, 'application/json; charset=utf-8');
  }

  if (request.method === 'POST') {
    if (typeof env.GPU_WRITE_TOKEN !== 'string' || env.GPU_WRITE_TOKEN.length < 32) return text('GPU_WRITE_TOKEN not set', 503, cors, plain);
    if (!gpuWriter(request, env)) return text('Unauthorized', 401, cors, plain);
    if (Number(request.headers.get('Content-Length') || '0') > MAX_GPU_BODY) return text('Payload too large', 413, cors, plain);
    const body = await request.text();
    if (body.length > MAX_GPU_BODY) return text('Payload too large', 413, cors, plain);
    let p;
    try { p = JSON.parse(body); } catch { return text('Invalid JSON', 400, cors, plain); }
    const now = Math.floor(Date.now() / 1000);
    const exp = Math.floor(Number(p?.exp));
    if (p?.v !== 1 || typeof p.iv !== 'string' || p.iv.length !== 16 || !B64URL.test(p.iv)
      || typeof p.ct !== 'string' || p.ct.length < 24 || p.ct.length > 6000 || !B64URL.test(p.ct)
      || !(exp >= now + 120 && exp <= now + 7 * 86400) || typeof p.revokeHash !== 'string' || !HEX64.test(p.revokeHash)) {
      return text('Invalid GPU entry', 400, cors, plain);
    }
    const record = { v: 1, iv: p.iv, ct: p.ct, exp, revokeHash: p.revokeHash };
    await env.ROLEPLAY_KV.put(GPU_KEY, JSON.stringify(record), { expiration: exp });
    return text('ok', 200, cors, plain);
  }

  if (request.method === 'DELETE') {
    let allowed = gpuWriter(request, env);
    const revoke = request.headers.get('X-GPU-Revoke') || '';
    if (!allowed && HEX64.test(revoke)) {
      const record = await readGpu(env);
      allowed = !!record && sameString(await sha256hex(revoke), record.revokeHash);
    }
    if (!allowed) return text('Unauthorized', 401, cors, plain);
    await env.ROLEPLAY_KV.delete(GPU_KEY);
    return text('ok', 200, cors, plain);
  }

  return text('Method not allowed', 405, cors, plain);
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders();
    const url = new URL(request.url);
    const isNvidia = !url.searchParams.has('kv') && url.searchParams.get('url') === NVIDIA_CHAT_URL;
    if (isNvidia) cors['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, HTTP-Referer, X-Title';
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    if (url.searchParams.get('kv') === 'hidden') {
      if (!env.ROLEPLAY_KV) return text('KV not bound', 503, cors, 'text/plain; charset=utf-8');

      if (request.method === 'GET') {
        const ids = await readHidden(env);
        return text(JSON.stringify(ids), 200, cors, 'application/json; charset=utf-8');
      }

      if (request.method === 'POST') {
        if (!authorized(request, env)) return text('Unauthorized', 401, cors, 'text/plain; charset=utf-8');
        const declared = Number(request.headers.get('Content-Length') || '0');
        if (declared > MAX_KV_BODY) return text('Payload too large', 413, cors, 'text/plain; charset=utf-8');
        const body = await request.text();
        if (body.length > MAX_KV_BODY) return text('Payload too large', 413, cors, 'text/plain; charset=utf-8');
        let parsed;
        try { parsed = JSON.parse(body); }
        catch { return text('Invalid JSON', 400, cors, 'text/plain; charset=utf-8'); }
        const ids = sanitizeHiddenIds(parsed);
        if (!ids) return text('Invalid hide list', 400, cors, 'text/plain; charset=utf-8');
        await env.ROLEPLAY_KV.put('hidden-bots', JSON.stringify(ids));
        return text('ok', 200, cors, 'text/plain; charset=utf-8');
      }

      return text('Method not allowed', 405, cors, 'text/plain; charset=utf-8');
    }

    if (url.searchParams.get('kv') === 'gpu') {
      try {
        return await gpuEndpoint(request, env, cors);
      } catch {
        return text('GPU entry error', 500, cors, 'text/plain; charset=utf-8');
      }
    }

    if (isNvidia && request.method === 'POST') {
      try {
        return await nvidiaChat(request, cors);
      } catch {
        return text('Proxy error', 502, cors, 'text/plain; charset=utf-8');
      }
    }

    if (request.method !== 'GET') return text('Method not allowed', 405, cors, 'text/plain; charset=utf-8');

    // searchParams.get decodes once. Do not decode again — a second decode
    // is a classic way to smuggle a host past an allowlist.
    const target = allowedProxyUrl(url.searchParams.get('url') || '');
    if (!target) {
      return text(url.searchParams.get('url') ? 'URL not allowed' : 'Missing url param', url.searchParams.get('url') ? 403 : 400, cors, 'text/plain; charset=utf-8');
    }

    try {
      return await proxy(target, cors);
    } catch {
      return text('Proxy error', 502, cors, 'text/plain; charset=utf-8');
    }
  },
};
