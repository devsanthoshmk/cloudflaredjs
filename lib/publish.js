import path from 'node:path';

export const DEFAULT_PUBLISH_URL = (
  process.env.CFJS_PUBLISH_URL || 'https://cfjs.sanpro.workers.dev'
).replace(/\/+$/, '');

export const DEFAULT_PAGES_URL = (
  process.env.CFJS_PAGES_URL || 'https://cfdjs.pages.dev'
).replace(/\/+$/, '');

export const KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const RESERVED_KEYS = new Set(['_u', '_health']);

export function normalizePublishUrl(
  raw,
  { flagName = '--publish', defaultUrl = DEFAULT_PUBLISH_URL } = {}
) {
  let candidate;
  if (raw === true) {
    candidate = defaultUrl;
  } else {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) {
      throw new Error(`${flagName} must be a non-empty http(s) URL.`);
    }
    candidate = trimmed.toLowerCase() === 'default' ? defaultUrl : trimmed;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid ${flagName} URL: ${candidate}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid ${flagName} URL protocol "${parsed.protocol}". Expected http: or https:.`
    );
  }

  return candidate.replace(/\/+$/, '');
}

export function validateKey(raw, { flagName = '--key' } = {}) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key || !KEY_RE.test(key) || RESERVED_KEYS.has(key)) {
    throw new Error(
      `Invalid ${flagName}. Use 1-64 characters matching [a-zA-Z0-9_-] (cannot be _u or _health).`
    );
  }
  return key;
}

export function deriveDefaultKey(port, cwd = process.cwd()) {
  const rawBase = path.basename(cwd || process.cwd()) || 'cfjs';
  const sanitizedBase = rawBase
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  const suffix = `-${port}`;
  const maxBaseLen = Math.max(1, 64 - suffix.length);
  const trimmedBase = sanitizedBase.slice(0, maxBaseLen).replace(/[-_]+$/g, '');
  const candidate = trimmedBase ? `${trimmedBase}${suffix}` : `cfjs${suffix}`;
  if (!KEY_RE.test(candidate) || RESERVED_KEYS.has(candidate)) {
    return `cfjs${suffix}`;
  }
  return candidate;
}

export async function publishTunnelUrl({
  endpoint,
  workerUrl,
  key,
  url,
  token,
  pagesUrl = DEFAULT_PAGES_URL,
}) {
  const base = (endpoint || workerUrl || DEFAULT_PUBLISH_URL).replace(/\/+$/, '');
  const pagesBase = (pagesUrl || DEFAULT_PAGES_URL).replace(/\/+$/, '');
  const encodedKey = encodeURIComponent(key);
  const putEndpoint = `${base}/_u/${encodedKey}`;
  const proxyUrl = `${base}/${encodedKey}`;
  const fullPagesUrl = `${pagesBase}/${encodedKey}`;

  const headers = { 'content-type': 'application/json' };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  const res = await fetch(putEndpoint, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(
      `HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`
    );
    err.status = res.status;
    err.endpoint = putEndpoint;
    throw err;
  }

  return {
    ok: true,
    url,
    key,
    endpoint: putEndpoint,
    proxyUrl,
    pagesUrl: fullPagesUrl,
    status: res.status,
  };
}
