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
//   A GPU started from the PC is encrypted on the PC. Secret GPU_WRITE_TOKEN
//   (or GPU_PAIRING_SECRET, from which it is derived).
//   POST   ?gpu=control  Start / Stop / status / price from the site, signed
//                       with the pairing code (secrets VAST_API_KEY,
//                       TAILSCALE_AUTH_KEY, GPU_PAIRING_SECRET). See below.
//   POST   ?gpu=boot|certs|ready   calls from a GPU the Worker rented, with
//                       its per-rental token (X-GPU-Rental).
//   Without these secrets the new routes answer 503 and nothing else changes.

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

function secretOf(env, name) {
  return typeof env[name] === 'string' ? env[name].trim() : '';
}

// The write token: the GPU_WRITE_TOKEN secret, or derived from GPU_PAIRING_SECRET.
async function gpuWriteToken(env) {
  const direct = secretOf(env, 'GPU_WRITE_TOKEN');
  if (direct.length >= 32) return direct;
  const code = secretOf(env, 'GPU_PAIRING_SECRET');
  return PAIRING_CODE.test(code) ? bytesHex(await pairingDerive(code, 'worker-write')) : '';
}

async function gpuWriter(request, env) {
  const secret = await gpuWriteToken(env);
  return secret.length >= 32 && sameString((request.headers.get('X-GPU-Token') || '').trim(), secret);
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
    if ((await gpuWriteToken(env)).length < 32) return text('GPU_WRITE_TOKEN not set', 503, cors, plain);
    if (!(await gpuWriter(request, env))) return text('Unauthorized', 401, cors, plain);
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
    let allowed = await gpuWriter(request, env);
    const revoke = request.headers.get('X-GPU-Revoke') || '';
    if (!allowed && HEX64.test(revoke)) {
      const record = await readGpu(env);
      allowed = !!record && sameString(await sha256hex(revoke), record.revokeHash);
    }
    if (!allowed) return text('Unauthorized', 401, cors, plain);
    await env.ROLEPLAY_KV.delete(GPU_KEY);
    await env.ROLEPLAY_KV.delete(GPU_CONTROL_KEY);
    return text('ok', 200, cors, plain);
  }

  return text('Method not allowed', 405, cors, plain);
}

// ── My GPU control: Start / Stop / status from the site, PC off ─────────
// Secrets (Cloudflare only): VAST_API_KEY, TAILSCALE_AUTH_KEY, GPU_PAIRING_SECRET.
// The site signs every request with an HMAC key derived from the pairing code;
// a request is accepted once (nonce) and only within 60 seconds of its time.
// The GPU it rents gets a per-rental token, good only for boot/certs/ready
// below and for expiring its own site entry.
// Limits: one GPU at a time, at most GPU_MAX_DPH, datacenter (Secure Cloud)
// verified machines only, auto-stop after 20 idle minutes, at most 6 hours,
// no start with less than $1 credit.
const GPU_CONTROL_KEY = 'gpu-control';
const GPU_CERTS_KEY = 'gpu-certs';
const GPU_LOCK_KEY = 'gpu-start-lock';
const GPU_LABEL = 'kimi-bridge-gpu'; // same label as the PC's Start GPU, so both see one GPU
const GPU_MAX_DPH = 0.40;
const GPU_MIN_CREDIT = 1;
const GPU_MAX_HOURS = 6;
const GPU_IDLE_MINUTES = 20;
const GPU_SITE_ORIGIN = 'https://alyssio.github.io';
const GPU_IMAGE = 'ghcr.io/ggml-org/llama.cpp:server-cuda-b11870';
const GPU_DISK_GB = 35;
const GPU_VRAM_MIB = 23420; // Cydonia 24B Q6_K + 32K q8_0 cache, with margin (kimi-bridge gpu/vast.js)
const GPU_MODEL = { id: 'rented-gpu/cydonia-24b-v4.3', repo: 'TheDrummer/Cydonia-24B-v4.3-GGUF', file: 'Cydonia-24B-v4zg-Q6_K.gguf', sizeGB: 19.35 };
const GPU_SIG_WINDOW = 60;
const PAIRING_CODE = /^gpu1-[A-Za-z0-9_-]{43}$/;
const VAST_BASE = 'https://console.vast.ai';
const MAX_CERTS_BODY = 65536;
const CERT_NAME = /^[A-Za-z0-9._-]{1,120}$/;
// Generated from kimi-bridge gpu/vast.js onstartScript(); regenerate it there when that changes.
const GPU_ONSTART = "#!/bin/bash\nmkdir -p /workspace/bin && cd /workspace\nfor v in CONTAINER_API_KEY CONTAINER_ID SERVER_KEY MODEL_REPO MODEL_FILE MODEL_ALIAS IDLE_MINUTES MAX_HOURS REVOKE_TOKEN WORKER_URL SITE_ORIGIN RENTAL_TOKEN; do\n  if [ -z \"${!v}\" ]; then val=$(tr '\\0' '\\n' </proc/1/environ | sed -n \"s/^$v=//p\" | head -n1); export \"$v=$val\"; fi\ndone\nif [ ${#SERVER_KEY} -lt 32 ]; then echo \"no SERVER_KEY, refusing to start\" >/workspace/server.log; exit 1; fi\ncat >/workspace/Caddyfile <<'CADDY_END'\n{\n\tadmin off\n\tauto_https off\n\tpersist_config off\n}\nhttp://:8081 {\n\t# Any Host (Funnel sends the public name), but listening on localhost only.\n\tbind 127.0.0.1\n\t@preflight {\n\t\tmethod OPTIONS\n\t\theader Origin {$SITE_ORIGIN}\n\t\tpath /v1/chat/completions /v1/models\n\t}\n\thandle @preflight {\n\t\theader Access-Control-Allow-Origin {$SITE_ORIGIN}\n\t\theader Access-Control-Allow-Methods \"GET, POST, OPTIONS\"\n\t\theader Access-Control-Allow-Headers \"Authorization, Content-Type, HTTP-Referer, X-Title\"\n\t\theader Access-Control-Max-Age 600\n\t\theader Vary Origin\n\t\trespond 204\n\t}\n\t@allowed {\n\t\tmethod GET POST\n\t\theader Origin {$SITE_ORIGIN}\n\t\theader Authorization \"Bearer {$SERVER_KEY}\"\n\t\tpath /v1/chat/completions /v1/models\n\t}\n\thandle @allowed {\n\t\theader >Access-Control-Allow-Origin {$SITE_ORIGIN}\n\t\theader >Vary Origin\n\t\trequest_body {\n\t\t\tmax_size 4MB\n\t\t}\n\t\treverse_proxy 127.0.0.1:8080 {\n\t\t\tflush_interval -1\n\t\t\theader_up -Origin\n\t\t\theader_down -Access-Control-*\n\t\t\theader_down Cache-Control \"no-store, no-transform\"\n\t\t}\n\t}\n\thandle {\n\t\theader Vary Origin\n\t\trespond \"Forbidden\" 403\n\t}\n}\nCADDY_END\ncat >/workspace/tools.sh <<'TOOLS_END'\n#!/bin/bash\nset -e\nmkdir -p /tmp/tools && cd /tmp/tools\ncurl -fsSL -o ts.tgz https://pkgs.tailscale.com/stable/tailscale_1.106.6_amd64.tgz\necho \"c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7  ts.tgz\" | sha256sum -c -\ntar xzf ts.tgz\ncp tailscale_1.106.6_amd64/tailscale tailscale_1.106.6_amd64/tailscaled /workspace/bin/\ncurl -fsSL -o caddy.tgz https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz\necho \"0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75  caddy.tgz\" | sha512sum -c -\ntar xzf caddy.tgz caddy\ncp caddy /workspace/bin/caddy\nchmod 755 /workspace/bin/caddy /workspace/bin/tailscale /workspace/bin/tailscaled\nnohup /workspace/bin/caddy run --config /workspace/Caddyfile --adapter caddyfile >/workspace/caddy.log 2>&1 &\necho tools ready\nTOOLS_END\nchmod +x /workspace/tools.sh\nnohup /workspace/tools.sh >/workspace/tools.log 2>&1 &\n# ts-up.sh is run by Start GPU over SSH. stdin: line 1 = Tailscale auth key, then\n# \"name base64\" lines with the certificate files saved on the PC (reused, so a\n# new GPU does not ask Let's Encrypt for a new certificate each time).\ncat >/workspace/ts-up.sh <<'TSUP_END'\n#!/bin/bash\nTS=/workspace/ts; T=\"/workspace/bin/tailscale --socket=$TS/sock\"\nmkdir -p $TS/certs && chmod 700 $TS\nread -r AUTHKEY\nwhile read -r name b64; do\n  case \"$name\" in \"\"|*[!A-Za-z0-9._-]*) continue;; esac\n  printf '%s' \"$b64\" | base64 -d >\"$TS/certs/$name\" && chmod 600 \"$TS/certs/$name\"\ndone\nfor i in $(seq 1 90); do [ -x /workspace/bin/caddy ] && break; sleep 2; done\n[ -x /workspace/bin/caddy ] || { echo \"ERR=tools not installed: $(tail -n 2 /workspace/tools.log | tr '\\n' ' ')\"; exit 1; }\npgrep -x tailscaled >/dev/null || { nohup /workspace/bin/tailscaled --tun=userspace-networking --statedir=$TS --socket=$TS/sock >/workspace/tailscaled.log 2>&1 & sleep 3; }\numask 077; printf '%s' \"$AUTHKEY\" >$TS/authkey; unset AUTHKEY\nout=$($T up --auth-key=file:$TS/authkey --hostname=roleplay-gpu --accept-dns=false --timeout=90s 2>&1); rc=$?\n: >$TS/authkey\n[ $rc = 0 ] || { echo \"ERR=tailscale up: $(echo \"$out\" | tr '\\n' ' ' | cut -c1-300)\"; exit 1; }\nDNS=$($T status --self --peers=false --json | sed -n 's/^ *\"DNSName\": *\"\\([^\"]*\\)\".*/\\1/p' | head -n1); DNS=${DNS%.}\necho \"DNS=$DNS\"\nout=$(timeout 45 $T funnel --bg 8081 2>&1)\nurl=$(echo \"$out\" | grep -o 'https://login.tailscale.com/[^ ]*' | head -n1)\n[ -n \"$url\" ] && { echo \"NEEDS=$url\"; exit 2; }\n# Funnel not allowed in the tailnet policy yet: wait for the owner to allow it.\necho \"$out\" | grep -qi 'node attribute not set' && { echo \"NEEDS=https://login.tailscale.com/admin/acls/file\"; exit 2; }\n$T funnel status 2>&1 | grep -q \"$DNS\" || { echo \"ERR=funnel: $(echo \"$out\" | tr '\\n' ' ' | cut -c1-300)\"; exit 1; }\ncd /tmp && out=$(timeout 120 $T cert --cert-file=/tmp/c.crt --key-file=/tmp/c.key \"$DNS\" 2>&1); rc=$?; : >/tmp/c.key\nurl=$(echo \"$out\" | grep -o 'https://login.tailscale.com/[^ ]*' | head -n1)\n[ -n \"$url\" ] && { echo \"NEEDS=$url\"; exit 2; }\n[ $rc = 0 ] || echo \"WARN=certificate: $(echo \"$out\" | tr '\\n' ' ' | cut -c1-200)\"\nfor f in $TS/certs/*; do [ -f \"$f\" ] && echo \"CERT=$(basename \"$f\") $(base64 -w0 \"$f\")\"; done\necho \"FUNNEL=ok\"\nTSUP_END\nchmod +x /workspace/ts-up.sh\n# Rented by the Worker (Start on the site, PC off): no SSH from the PC, so this\n# machine fetches the Tailscale key and saved certificate once from the Worker\n# with its rental token, starts Funnel itself, hands the certificate back and\n# reports its address when the model answers. Unused when the PC starts it.\nif [ -n \"$RENTAL_TOKEN\" ] && [ -n \"$WORKER_URL\" ]; then\ncat >/workspace/worker-boot.sh <<'BOOT_END'\n#!/bin/bash\nlog(){ echo \"$(date -u +%FT%TZ) $*\" >>/workspace/boot.log; }\nH=\"X-GPU-Rental: $RENTAL_TOKEN\"\nboot=\"\"\nfor i in $(seq 1 30); do boot=$(curl -fs -m 20 -X POST -H \"$H\" \"$WORKER_URL?gpu=boot\") && break; sleep 10; done\n[ -n \"$boot\" ] || { log \"no boot data from the Worker\"; exit 1; }\nfor i in 1 2 3 4 5 6; do\n  out=$(printf '%s\\n' \"$boot\" | bash /workspace/ts-up.sh)\n  echo \"$out\" | grep -q '^FUNNEL=ok' && break\n  log \"ts-up: $(echo \"$out\" | grep -E '^(ERR|NEEDS)=' | head -n 2 | tr '\\n' ' ')\"; sleep 30\ndone\nboot=\"\"\necho \"$out\" | grep -q '^FUNNEL=ok' || { log \"Funnel did not start\"; exit 1; }\ndns=$(echo \"$out\" | sed -n 's/^DNS=//p' | head -n1)\necho \"$out\" | grep '^CERT=' | curl -s -m 30 -o /dev/null -X POST -H \"$H\" --data-binary @- \"$WORKER_URL?gpu=certs\"\nfor i in $(seq 1 240); do\n  [ \"$(curl -s -o /dev/null -w '%{http_code}' -H \"Authorization: Bearer $SERVER_KEY\" http://127.0.0.1:8080/health)\" = 200 ] && break; sleep 10\ndone\nfor i in $(seq 1 30); do\n  code=$(curl -s -o /dev/null -w '%{http_code}' -m 60 -X POST -H \"$H\" -H 'Content-Type: application/json' -d \"{\\\"url\\\":\\\"https://$dns\\\"}\" \"$WORKER_URL?gpu=ready\")\n  log \"ready -> $code\"; [ \"$code\" = 200 ] && break; sleep 20\ndone\nBOOT_END\nchmod +x /workspace/worker-boot.sh\nnohup /workspace/worker-boot.sh >/dev/null 2>&1 &\nfi\ncat >/workspace/idle.sh <<'EOF'\n#!/bin/bash\nIDLE=${IDLE_MINUTES:-20}; MAXH=${MAX_HOURS:-6}\nstart=$(date +%s); last=$start; prev=\"\"; ready=0\nlog(){ echo \"$(date -u +%FT%TZ) $*\" >>/workspace/idle.log; }\nlog \"watcher on: idle ${IDLE} min, max ${MAXH} h\"\nwhile sleep 30; do\n  m=$(curl -s -m 10 -H \"Authorization: Bearer $SERVER_KEY\" http://127.0.0.1:8080/metrics)\n  sig=$(echo \"$m\" | grep -E '^llamacpp:(prompt_tokens_total|tokens_predicted_total) ' | tr '\\n' ' ')\n  busy=$(echo \"$m\" | awk '/^llamacpp:requests_processing /{printf \"%d\",$2}')\n  now=$(date +%s)\n  # The idle clock starts when the model is serving; loading gets 30 minutes.\n  if [ -n \"$sig\" ] && [ $ready = 0 ]; then ready=1; last=$now; prev=$sig; log \"model ready\"; fi\n  if [ -n \"$sig\" ] && { [ \"$sig\" != \"$prev\" ] || [ \"${busy:-0}\" -gt 0 ]; }; then last=$now; prev=$sig; fi\n  limit=$((IDLE*60)); [ $ready = 0 ] && limit=1800\n  if [ $((now-last)) -ge $limit ] || [ $((now-start)) -ge $((MAXH*3600)) ]; then\n    log \"ending rental (idle $(( (now-last)/60 )) min, up $(( (now-start)/60 )) min)\"\n    if [ -n \"$REVOKE_TOKEN\" ] && [ -n \"$WORKER_URL\" ]; then\n      code=$(curl -s -m 15 -o /dev/null -w '%{http_code}' -X DELETE -H \"X-GPU-Revoke: $REVOKE_TOKEN\" \"$WORKER_URL?kv=gpu\")\n      log \"site entry expired -> $code\"\n    fi\n    [ -x /workspace/bin/tailscale ] && timeout 20 /workspace/bin/tailscale --socket=/workspace/ts/sock logout >/dev/null 2>&1\n    for i in 1 2 3; do\n      code=$(curl -s -o /workspace/destroy.out -w '%{http_code}' -X DELETE -H \"Authorization: Bearer $CONTAINER_API_KEY\" https://console.vast.ai/api/v0/instances/$CONTAINER_ID/)\n      log \"destroy -> $code\"; [ \"$code\" = 200 ] && exit 0\n      code=$(curl -s -o /workspace/stop.out -w '%{http_code}' -X PUT -H \"Authorization: Bearer $CONTAINER_API_KEY\" -H 'Content-Type: application/json' -d '{\"state\":\"stopped\"}' https://console.vast.ai/api/v0/instances/$CONTAINER_ID/)\n      log \"stop -> $code\"; [ \"$code\" = 200 ] && exit 0\n      sleep 20\n    done\n  fi\ndone\nEOF\nchmod +x /workspace/idle.sh\nnohup /workspace/idle.sh >/dev/null 2>&1 &\nexport LLAMA_CACHE=/workspace/models\n# Vast's SSH mode drops the image's library path; the server's .so files are in /app.\nexport LD_LIBRARY_PATH=/app:${LD_LIBRARY_PATH}\nnohup /app/llama-server --hf-repo \"$MODEL_REPO\" --hf-file \"$MODEL_FILE\" --alias \"$MODEL_ALIAS\" \\\n  -ngl 999 -fit off -c 32768 -ctk q8_0 -ctv q8_0 -np 1 -fa on --jinja --metrics --no-webui \\\n  --host 127.0.0.1 --port 8080 --api-key \"$SERVER_KEY\" >/workspace/server.log 2>&1 &\n";

class GpuError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const utf8 = value => new TextEncoder().encode(value);
const bytesHex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
const randomHex = n => bytesHex(crypto.getRandomValues(new Uint8Array(n)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function base64UrlToBytes(value) {
  let s = String(value).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
function bytesToBase64Url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Same derivation as the PC (gpu/pairing.js) and the site.
async function pairingDerive(code, info) {
  const ikm = await crypto.subtle.importKey('raw', base64UrlToBytes(code.slice(5)), 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8('kimi-bridge-gpu-v1'), info: utf8(info) }, ikm, 256);
}

function pairingCode(env) {
  const code = secretOf(env, 'GPU_PAIRING_SECRET');
  if (!PAIRING_CODE.test(code)) throw new GpuError('GPU control is not set up in the Worker (GPU_PAIRING_SECRET).', 503);
  return code;
}

async function verifyControl(request, env, bodyText) {
  const code = pairingCode(env);
  const sig = (request.headers.get('X-GPU-Sig') || '').toLowerCase();
  if (!HEX64.test(sig)) throw new GpuError('Unsigned request.', 401);
  const key = await crypto.subtle.importKey('raw', await pairingDerive(code, 'control'), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  if (!(await crypto.subtle.verify('HMAC', key, hexToBytes(sig), utf8(bodyText)))) {
    throw new GpuError('The request was not signed with your pairing code.', 401);
  }
  let body;
  try { body = JSON.parse(bodyText); } catch { throw new GpuError('Invalid JSON', 400); }
  const age = Math.abs(Date.now() / 1000 - Number(body?.ts));
  if (!(age <= GPU_SIG_WINDOW)) throw new GpuError('The request is too old (check the device clock).', 401);
  if (typeof body.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(body.nonce)) throw new GpuError('Bad nonce', 400);
  const nonceKey = `gpu-nonce:${body.nonce}`;
  if (await env.ROLEPLAY_KV.get(nonceKey)) throw new GpuError('This request was already used.', 401);
  await env.ROLEPLAY_KV.put(nonceKey, '1', { expirationTtl: GPU_SIG_WINDOW * 3 });
  return body;
}

async function vast(env, method, path, body) {
  const key = secretOf(env, 'VAST_API_KEY');
  if (!key) throw new GpuError('VAST_API_KEY is not set in the Worker.', 503);
  const res = await fetch(path.startsWith('/api/v1/') ? VAST_BASE + path : `${VAST_BASE}/api/v0${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  let data = {};
  try { data = JSON.parse(raw); } catch { /* not JSON */ }
  if (!res.ok) {
    const error = new GpuError(`Vast.ai: ${String(data.msg || data.error || data.detail || `HTTP ${res.status}`).slice(0, 160)}`, 502);
    error.vastStatus = res.status;
    throw error;
  }
  return data;
}

async function vastMine(env) {
  const rows = [];
  const params = { select_filters: {}, order_by: [{ col: 'id', dir: 'asc' }], limit: 25 };
  for (let page = 0; page < 4; page++) {
    const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))}`).join('&');
    const d = await vast(env, 'GET', `/api/v1/instances/?${qs}`);
    if (!Array.isArray(d.instances)) throw new GpuError('Vast.ai returned an unexpected instance list.', 502);
    rows.push(...d.instances);
    if (!d.next_token) break;
    params.after_token = d.next_token;
  }
  return rows.filter(i => i.label === GPU_LABEL);
}

async function vastCredit(env) {
  return Number((await vast(env, 'GET', '/users/current/')).credit || 0);
}

// Cheapest verified datacenter offer that fits, at most GPU_MAX_DPH.
async function gpuOffers(env) {
  const d = await vast(env, 'POST', '/bundles/', {
    verified: { eq: true }, external: { eq: false }, rentable: { eq: true }, rented: { eq: false },
    datacenter: { eq: true }, num_gpus: { eq: 1 }, gpu_ram: { gte: GPU_VRAM_MIB },
    disk_space: { gte: GPU_DISK_GB }, inet_down: { gte: 800 }, reliability: { gte: 0.98 },
    cuda_max_good: { gte: 12.8 }, direct_port_count: { gte: 1 }, dph_total: { lte: GPU_MAX_DPH },
    order: [['dph_total', 'asc']], type: 'on-demand', limit: 100, allocated_storage: GPU_DISK_GB,
  });
  return (d.offers || [])
    .filter(o => o.hosting_type === 1 && o.verification === 'verified' && !/^CMP\b/.test(o.gpu_name || ''))
    .filter(o => o.gpu_ram >= GPU_VRAM_MIB && o.dph_total > 0 && o.dph_total <= GPU_MAX_DPH)
    .sort((a, b) => a.dph_total - b.dph_total);
}

function offerSummary(o) {
  return {
    offerId: o.id,
    gpu: o.gpu_name,
    dph: Math.round(o.dph_total * 10000) / 10000,
    where: String(o.geolocation || '').split(',')[0],
    fee: Math.round(((GPU_MODEL.sizeGB + 3.5) * (o.inet_down_cost || 0) + o.dph_total * 0.1) * 100) / 100,
  };
}

const isActive = i => !['exited', 'offline', 'stopped'].includes(i.actual_status) || i.intended_status === 'running';

async function readControl(env) {
  try { return JSON.parse((await env.ROLEPLAY_KV.get(GPU_CONTROL_KEY)) || 'null'); } catch { return null; }
}

async function gpuStatus(env) {
  const now = Date.now() / 1000;
  const mine = await vastMine(env);
  const live = [];
  for (const inst of mine) {
    // Budget guard on top of the GPU's own: nothing runs past the max hours.
    if (Number(inst.start_date) && now - Number(inst.start_date) > GPU_MAX_HOURS * 3600 + 600) {
      await vast(env, 'DELETE', `/instances/${inst.id}/`, {}).catch(() => {});
      continue;
    }
    live.push(inst);
  }
  if (!live.length) {
    const control = await readControl(env);
    if (!control || now - Number(control.startedAt) > 180) {
      await env.ROLEPLAY_KV.delete(GPU_KEY);
      await env.ROLEPLAY_KV.delete(GPU_CONTROL_KEY);
      return { state: 'off' };
    }
    return { state: 'starting', gpu: control.gpu, dph: control.dph, detail: 'renting' };
  }
  const inst = live[0];
  const ready = !!(await readGpu(env));
  return {
    state: ready ? 'ready' : 'starting',
    gpu: inst.gpu_name,
    dph: Math.round(Number(inst.dph_total) * 10000) / 10000,
    since: Number(inst.start_date) || null,
    detail: ready ? '' : String(inst.status_msg || inst.actual_status || 'loading').trim().slice(0, 80),
  };
}

async function gpuStart(env, body) {
  const offerId = Number(body.offerId);
  const maxDph = Number(body.maxDph);
  if (!Number.isInteger(offerId) || !(maxDph > 0)) throw new GpuError('Bad start request.', 400);
  if (await env.ROLEPLAY_KV.get(GPU_LOCK_KEY)) throw new GpuError('A start is already in progress.', 409);
  if ((await vastMine(env)).some(isActive)) throw new GpuError('A GPU is already running. Only one at a time.', 409);
  const credit = await vastCredit(env);
  if (credit < GPU_MIN_CREDIT) throw new GpuError(`Your Vast.ai balance is $${credit.toFixed(2)}, under $${GPU_MIN_CREDIT.toFixed(2)}. Top it up first.`, 402);
  const offer = (await gpuOffers(env)).find(o => o.id === offerId);
  if (!offer) throw new GpuError('That GPU was just taken. Press Start again for a new price.', 409);
  if (offer.dph_total > Math.min(maxDph + 0.005, GPU_MAX_DPH)) throw new GpuError('The price went up. Press Start again to see the new price.', 409);

  await env.ROLEPLAY_KV.put(GPU_LOCK_KEY, '1', { expirationTtl: 120 });
  const rentalToken = randomHex(32);
  const serverKey = randomHex(32); // new random API key for every rental
  const workerUrl = 'https://chub-proxy.alyssa-a85.workers.dev';
  const created = await vast(env, 'PUT', `/asks/${offer.id}/`, {
    client_id: 'me',
    image: GPU_IMAGE,
    disk: GPU_DISK_GB,
    label: GPU_LABEL,
    runtype: 'ssh_direc ssh_proxy',
    onstart: GPU_ONSTART,
    env: {
      SERVER_KEY: serverKey,
      MODEL_REPO: GPU_MODEL.repo,
      MODEL_FILE: GPU_MODEL.file,
      MODEL_ALIAS: GPU_MODEL.id,
      IDLE_MINUTES: String(GPU_IDLE_MINUTES),
      MAX_HOURS: String(GPU_MAX_HOURS),
      REVOKE_TOKEN: rentalToken,
      RENTAL_TOKEN: rentalToken,
      WORKER_URL: workerUrl,
      SITE_ORIGIN: GPU_SITE_ORIGIN,
    },
    cancel_unavail: true,
  });
  if (!created.new_contract) throw new GpuError('Vast.ai did not create the GPU.', 502);
  const now = Math.floor(Date.now() / 1000);
  const control = {
    instanceId: created.new_contract, rentalHash: await sha256hex(rentalToken), serverKey,
    gpu: offer.gpu_name, dph: offer.dph_total, startedAt: now, ready: false,
  };
  await env.ROLEPLAY_KV.delete(GPU_KEY);
  await env.ROLEPLAY_KV.put(GPU_CONTROL_KEY, JSON.stringify(control), { expiration: now + GPU_MAX_HOURS * 3600 + 3600 });
  return { state: 'starting', gpu: offer.gpu_name, dph: offer.dph_total, detail: 'renting' };
}

// Destroys every GPU of this setup, expires the site entry, then checks with
// Vast.ai until each one is really gone.
async function gpuStop(env) {
  const mine = await vastMine(env);
  for (const inst of mine) {
    await vast(env, 'DELETE', `/instances/${inst.id}/`, {}).catch(error => {
      if (error.vastStatus !== 404) throw error;
    });
  }
  await env.ROLEPLAY_KV.delete(GPU_KEY);
  await env.ROLEPLAY_KV.delete(GPU_CONTROL_KEY);
  let left = mine.map(i => i.id);
  for (let attempt = 0; attempt < 8 && left.length; attempt++) {
    await sleep(2500);
    const still = [];
    for (const id of left) {
      try {
        const d = await vast(env, 'GET', `/instances/${id}/?owner=me`);
        if (d.instances) still.push(id);
      } catch (error) {
        if (error.vastStatus !== 404) still.push(id);
      }
    }
    left = still;
  }
  if (!left.length) left = (await vastMine(env)).map(i => i.id);
  return { state: left.length ? 'stopping' : 'off', gone: left.length === 0, stopped: mine.length };
}

async function gpuControl(request, env, cors) {
  const json = (data, status = 200) => text(JSON.stringify(data), status, { ...cors, 'Cache-Control': 'no-store' }, 'application/json; charset=utf-8');
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!env.ROLEPLAY_KV) return json({ error: 'KV not bound' }, 503);
  try {
    const bodyText = await request.text();
    if (bodyText.length > 2000) throw new GpuError('Payload too large', 413);
    const body = await verifyControl(request, env, bodyText);
    if (body.action === 'status') return json(await gpuStatus(env));
    if (body.action === 'quote') {
      if ((await vastMine(env)).some(isActive)) throw new GpuError('A GPU is already running. Only one at a time.', 409);
      const credit = await vastCredit(env);
      if (credit < GPU_MIN_CREDIT) throw new GpuError(`Your Vast.ai balance is $${credit.toFixed(2)}, under $${GPU_MIN_CREDIT.toFixed(2)}. Top it up first.`, 402);
      const offer = (await gpuOffers(env))[0];
      if (!offer) throw new GpuError(`No datacenter GPU is free at $${GPU_MAX_DPH.toFixed(2)}/hour or less right now. Try again later.`, 409);
      return json({ ...offerSummary(offer), credit: Math.round(credit * 100) / 100, idleMinutes: GPU_IDLE_MINUTES, maxHours: GPU_MAX_HOURS });
    }
    if (body.action === 'start') return json(await gpuStart(env, body));
    if (body.action === 'stop') return json(await gpuStop(env));
    throw new GpuError('Unknown action', 400);
  } catch (error) {
    return json({ error: error instanceof GpuError ? error.message : 'GPU control error' }, error instanceof GpuError ? error.status : 500);
  }
}

// Calls from the rented GPU itself, authorised by its rental token.
async function gpuRental(request, env, cors, step) {
  const plain = 'text/plain; charset=utf-8';
  if (request.method !== 'POST') return text('Method not allowed', 405, cors, plain);
  if (!env.ROLEPLAY_KV) return text('KV not bound', 503, cors, plain);
  const token = request.headers.get('X-GPU-Rental') || '';
  const control = HEX64.test(token) ? await readControl(env) : null;
  if (!control || !sameString(await sha256hex(token), control.rentalHash)) return text('Unauthorized', 401, cors, plain);

  if (step === 'boot') {
    if (control.ready) return text('Already set up', 409, cors, plain);
    const authKey = secretOf(env, 'TAILSCALE_AUTH_KEY');
    if (!authKey) return text('TAILSCALE_AUTH_KEY not set', 503, cors, plain);
    let certs = {};
    try { certs = JSON.parse((await env.ROLEPLAY_KV.get(GPU_CERTS_KEY)) || '{}'); } catch { certs = {}; }
    const lines = [authKey, ...Object.entries(certs).filter(([name]) => CERT_NAME.test(name)).map(([name, b64]) => `${name} ${b64}`)];
    return text(`${lines.join('\n')}\n`, 200, { ...cors, 'Cache-Control': 'no-store' }, plain);
  }

  const body = await request.text();
  if (body.length > MAX_CERTS_BODY) return text('Payload too large', 413, cors, plain);

  if (step === 'certs') {
    const certs = {};
    for (const line of body.split('\n')) {
      const m = line.trim().match(/^CERT=(\S+) ([A-Za-z0-9+/=]{1,40000})$/);
      if (m && CERT_NAME.test(m[1])) certs[m[1]] = m[2];
    }
    if (Object.keys(certs).length) await env.ROLEPLAY_KV.put(GPU_CERTS_KEY, JSON.stringify(certs));
    return text('ok', 200, cors, plain);
  }

  if (step === 'ready') {
    let url;
    try { url = new URL(JSON.parse(body).url); } catch { return text('Bad url', 400, cors, plain); }
    if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(url.hostname) || url.pathname !== '/') return text('Bad url', 400, cors, plain);
    // The address must answer as the filtered model server, for the site, with this rental's key.
    let ok = false;
    try {
      const res = await fetch(`${url.origin}/v1/models`, { headers: { Origin: GPU_SITE_ORIGIN, Authorization: `Bearer ${control.serverKey}` } });
      const data = res.ok ? await res.json().catch(() => null) : null;
      ok = res.headers.get('Access-Control-Allow-Origin') === GPU_SITE_ORIGIN && Array.isArray(data?.data);
    } catch { ok = false; }
    if (!ok) return text('Not reachable yet', 503, cors, plain);
    const code = pairingCode(env);
    const exp = Number(control.startedAt) + GPU_MAX_HOURS * 3600 + 600;
    const key = await crypto.subtle.importKey('raw', await pairingDerive(code, 'enc'), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plainInfo = JSON.stringify({ url: url.origin, key: control.serverKey, model: GPU_MODEL.id, gpu: control.gpu, startedAt: new Date(control.startedAt * 1000).toISOString(), exp });
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8('my-gpu-v1') }, key, utf8(plainInfo));
    const record = { v: 1, iv: bytesToBase64Url(iv), ct: bytesToBase64Url(ct), exp, revokeHash: control.rentalHash };
    await env.ROLEPLAY_KV.put(GPU_KEY, JSON.stringify(record), { expiration: exp });
    await env.ROLEPLAY_KV.put(GPU_CONTROL_KEY, JSON.stringify({ ...control, ready: true }), { expiration: exp + 3000 });
    return text('ok', 200, cors, plain);
  }

  return text('Unknown step', 400, cors, plain);
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders();
    const url = new URL(request.url);
    const isNvidia = !url.searchParams.has('kv') && url.searchParams.get('url') === NVIDIA_CHAT_URL;
    if (isNvidia) cors['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, HTTP-Referer, X-Title';
    const gpuStep = url.searchParams.has('kv') || url.searchParams.has('url') ? null : url.searchParams.get('gpu');
    if (gpuStep === 'control') cors['Access-Control-Allow-Headers'] = 'Content-Type, X-GPU-Sig';
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    if (gpuStep === 'control') return gpuControl(request, env, cors);
    if (gpuStep === 'boot' || gpuStep === 'certs' || gpuStep === 'ready') {
      try {
        return await gpuRental(request, env, cors, gpuStep);
      } catch {
        return text('GPU error', 500, cors, 'text/plain; charset=utf-8');
      }
    }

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
