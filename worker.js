// TikTok reverse proxy — single-file Cloudflare Worker.
//
// The Worker origin itself serves www.tiktok.com (primary host). Other allowed
// hosts (tiktokv.com, *.tiktokcdn.com, ttwstatic.com, ...) are served under
// /__proxy/<host>/... and URLs in HTML/CSS/m3u8 plus runtime
// fetch/XHR/WebSocket/Worker calls are rewritten to stay on this origin, so the
// browser never talks to TikTok hosts directly.
//
// Deploy:
//   1. wrangler.toml:
//        name = "tiktok-proxy"
//        main = "tiktok-proxy-worker.js"
//        compatibility_date = "2024-09-23"
//        compatibility_flags = ["nodejs_compat"]
//   2. wrangler deploy
//   3. Open https://<worker>.workers.dev/ (a region hint may be needed,
//      e.g. /?region=US — TikTok geolocates by edge IP).
//
// Optional env var EXTRA_ALLOWED_DOMAINS (comma-separated) extends the host
// allowlist, e.g. "example-cdn.com,another-cdn.net".
//
// Caveats: TikTok signs many API calls (msToken, X-Bogus, _signature) against
// the real host and expects its own cookies. Login flows in particular may need
// EXTRA_ALLOWED_DOMAINS entries for the auth hosts you observe in DevTools.

const PROXY_PREFIX = '/__proxy';
const CLIENT_SHIM_PATH = '/__tproxy_client.js';
const HEALTH_PATH = '/__health';
const WORKER_QUERY_PARAM = '__tproxy_worker';
const PRIMARY_HOST = 'www.tiktok.com';
const PRIMARY_HOSTS = new Set(['www.tiktok.com']);
const DEFAULT_ALLOWED_DOMAINS = [
  'tiktok.com',
  'tiktokv.com',
  'tiktokv.us',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'ttwstatic.com',
  'byteimg.com',
  'ibytedtos.com',
  'ibyteimg.com',
  'byteoversea.com',
  'muscdn.com',
  'snssdk.com',
];

// No access gate in this build: cookies pass through unchanged.
function stripAuthCookie(cookieHeader) {
  return cookieHeader || undefined;
}

// ---- URL rewriting ----
const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function normalizeHostname(host) {
  if (!host || typeof host !== 'string') return '';
  return host.trim().toLowerCase().replace(/\.$/, '');
}

function isAllowedHost(hostname, allowedDomains = DEFAULT_ALLOWED_DOMAINS) {
  const clean = normalizeHostname(hostname);
  if (!clean || clean.length > 253) return false;
  if (IPV4_RE.test(clean) || !HOSTNAME_RE.test(clean)) return false;

  for (const domain of allowedDomains) {
    const d = normalizeHostname(domain);
    if (!d) continue;
    if (clean === d || clean.endsWith(`.${d}`)) {
      return true;
    }
  }
  return false;
}

function isPrimaryHost(hostname) {
  return PRIMARY_HOSTS.has(normalizeHostname(hostname));
}

function stripInternalQueryParams(rawPath) {
  const qIndex = rawPath.indexOf('?');
  if (qIndex === -1) {
    return { path: rawPath, isWorker: false };
  }

  const pathname = rawPath.slice(0, qIndex);
  const searchStr = rawPath.slice(qIndex + 1);
  const params = new URLSearchParams(searchStr);
  const isWorker = params.has(WORKER_QUERY_PARAM);
  if (!isWorker) {
    return { path: rawPath, isWorker: false };
  }

  params.delete(WORKER_QUERY_PARAM);
  const remaining = params.toString();
  return {
    path: remaining ? `${pathname}?${remaining}` : pathname,
    isWorker: true,
  };
}

function parseIncomingTarget(rawReqUrl, allowedDomains = DEFAULT_ALLOWED_DOMAINS) {
  const reqUrl = rawReqUrl || '/';
  const { path: cleanUrl, isWorker } = stripInternalQueryParams(reqUrl);

  const prefixWithSlash = `${PROXY_PREFIX}/`;
  if (cleanUrl.startsWith(prefixWithSlash)) {
    const rest = cleanUrl.slice(prefixWithSlash.length
