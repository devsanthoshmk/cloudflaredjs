const KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(["_u", "_health"]);
const COOKIE_NAME = "__cfjs_key";
const CACHE_TTL_MS = 3000;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

/** @type {Map<string, { url: string, updatedAt: number, expiresAt: number }>} */
const cache = new Map();

export function _clearCache() {
  cache.clear();
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function isValidKey(key) {
  return typeof key === "string" && KEY_RE.test(key) && !RESERVED_KEYS.has(key);
}

function normalizeHttpsUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}`;
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function isAuthorized(request, url, env) {
  const expected = env?.API_TOKEN;
  if (!expected) return true;

  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  const bearerToken = match ? match[1].trim() : null;
  const queryToken = url.searchParams.get("token");

  const provided = bearerToken ?? queryToken;
  if (!provided) return false;
  return timingSafeEqual(provided, expected);
}

function parseCookie(cookieHeader, name) {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const v = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return null;
}

function stripProxyCookie(cookieHeader) {
  if (!cookieHeader) return null;
  const kept = cookieHeader
    .split(";")
    .map((p) => p.trim())
    .filter((p) => {
      const idx = p.indexOf("=");
      if (idx === -1) return Boolean(p);
      return p.slice(0, idx).trim() !== COOKIE_NAME;
    });
  return kept.length > 0 ? kept.join("; ") : null;
}

function detectSubdomainKey(hostname, env) {
  const host = hostname.toLowerCase();
  const baseDomain = env?.BASE_DOMAIN?.trim().toLowerCase().replace(/^\.+/, "");

  if (baseDomain) {
    const suffix = `.${baseDomain}`;
    if (!host.endsWith(suffix)) return null;
    const sub = host.slice(0, host.length - suffix.length);
    if (!sub || sub.includes(".") || !isValidKey(sub)) return null;
    return sub;
  }

  if (
    host === "localhost" ||
    host.endsWith(".workers.dev") ||
    host.endsWith(".pages.dev") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  ) {
    return null;
  }

  const labels = host.split(".");
  if (labels.length >= 3 && isValidKey(labels[0])) {
    return labels[0];
  }
  return null;
}

async function getTunnel(env, key) {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && now < cached.expiresAt) {
    return { key, url: cached.url, updatedAt: cached.updatedAt };
  }

  const row = await env.DB.prepare(
    "SELECT key, url, updated_at FROM tunnels WHERE key = ?",
  )
    .bind(key)
    .first();

  if (!row) {
    cache.delete(key);
    return null;
  }

  cache.set(key, {
    url: row.url,
    updatedAt: row.updated_at,
    expiresAt: now + CACHE_TTL_MS,
  });

  return { key: row.key, url: row.url, updatedAt: row.updated_at };
}

async function upsertTunnel(env, key, url) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO tunnels (key, url, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at",
  )
    .bind(key, url, now)
    .run();

  cache.set(key, {
    url,
    updatedAt: now,
    expiresAt: now + CACHE_TTL_MS,
  });

  return { key, url, updatedAt: now };
}

async function deleteTunnel(env, key) {
  cache.delete(key);
  const res = await env.DB.prepare("DELETE FROM tunnels WHERE key = ?")
    .bind(key)
    .run();
  if (typeof res?.meta?.changes === "number") {
    return res.meta.changes > 0;
  }
  return true;
}

async function readJsonBody(request) {
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/json")) return {};
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

async function handleUpsert(request, url, env, explicitKey = null) {
  if (!isAuthorized(request, url, env)) {
    return json({ error: "Unauthorized" }, 401);
  }

  const body = await readJsonBody(request);
  const key = explicitKey ?? body.key ?? url.searchParams.get("key");
  const rawUrl = body.url ?? url.searchParams.get("url");

  if (!isValidKey(key)) {
    return json(
      { error: "Invalid key. Use 1-64 characters matching [a-zA-Z0-9_-]." },
      400,
    );
  }

  const normalizedUrl = normalizeHttpsUrl(rawUrl);
  if (!normalizedUrl) {
    return json({ error: "Invalid url. Must be a valid https:// URL." }, 400);
  }

  const record = await upsertTunnel(env, key, normalizedUrl);
  return json({ ok: true, ...record }, 200);
}

async function resolveTunnelForRequest(request, url, env) {
  const subdomainKey = detectSubdomainKey(url.hostname, env);
  if (subdomainKey) {
    const tunnel = await getTunnel(env, subdomainKey);
    if (!tunnel) return null;
    return {
      tunnel,
      forwardPath: url.pathname || "/",
      isExplicitPathPrefix: false,
      isSubdomain: true,
    };
  }

  const normalizedPathname = url.pathname.replace(/^\/+/, "/");
  const parts = normalizedPathname.split("/").filter(Boolean);
  if (parts.length > 0 && isValidKey(parts[0])) {
    const explicitKey = parts[0];
    const tunnel = await getTunnel(env, explicitKey);
    if (tunnel) {
      const prefix = `/${explicitKey}`;
      const forwardPath = normalizedPathname.slice(prefix.length) || "/";
      return {
        tunnel,
        forwardPath,
        isExplicitPathPrefix: true,
        isSubdomain: false,
      };
    }
  }

  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      const refUrl = new URL(referer);
      if (refUrl.host === url.host) {
        const refParts = refUrl.pathname.split("/").filter(Boolean);
        if (refParts.length > 0 && isValidKey(refParts[0])) {
          const tunnel = await getTunnel(env, refParts[0]);
          if (tunnel) {
            return {
              tunnel,
              forwardPath: url.pathname || "/",
              isExplicitPathPrefix: false,
              isSubdomain: false,
            };
          }
        }
      }
    } catch {
      // Ignore malformed Referer header
    }
  }

  const cookieKey = parseCookie(request.headers.get("Cookie"), COOKIE_NAME);
  if (cookieKey && isValidKey(cookieKey)) {
    const tunnel = await getTunnel(env, cookieKey);
    if (tunnel) {
      return {
        tunnel,
        forwardPath: url.pathname || "/",
        isExplicitPathPrefix: false,
        isSubdomain: false,
      };
    }
  }

  return null;
}

function rewriteLocation(location, requestUrl, upstreamTarget, tunnel, isSubdomain) {
  if (!location) return location;
  const trimmed = location.trim();
  if (!trimmed) return location;

  // Root-relative redirect ("/login") -> keep on subdomain or prepend "/<key>"
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    if (isSubdomain) return trimmed;
    const prefix = `/${tunnel.key}`;
    if (trimmed === prefix || trimmed.startsWith(`${prefix}/`)) {
      return trimmed;
    }
    return `${prefix}${trimmed}`;
  }

  // Only inspect protocol-relative ("//host/...") or absolute ("https://...") URLs;
  // relative paths like "step2" or "?page=2" resolve naturally in the browser.
  const isProtocolRelative = trimmed.startsWith("//");
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed);
  if (!isProtocolRelative && !hasScheme) {
    return location;
  }

  let parsed;
  try {
    parsed = new URL(trimmed, upstreamTarget.origin);
  } catch {
    return location;
  }

  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.host !== upstreamTarget.host
  ) {
    return location;
  }

  const tunnelBase = new URL(tunnel.url);
  const basePath = tunnelBase.pathname.replace(/\/+$/, "");
  let subPath = parsed.pathname || "/";
  if (basePath && (subPath === basePath || subPath.startsWith(`${basePath}/`))) {
    subPath = subPath.slice(basePath.length) || "/";
  }

  const mappedPath = isSubdomain ? subPath : `/${tunnel.key}${subPath}`;
  return `${requestUrl.origin}${mappedPath}${parsed.search}${parsed.hash}`;
}

async function proxyRequest(request, url, resolved) {
  const { tunnel, forwardPath, isExplicitPathPrefix, isSubdomain } = resolved;
  const upstreamUrl = `${tunnel.url}${forwardPath}${url.search}`;
  const upstreamTarget = new URL(upstreamUrl);

  const reqHeaders = new Headers(request.headers);
  reqHeaders.set("Host", upstreamTarget.host);
  reqHeaders.set("X-Forwarded-Host", url.host);
  reqHeaders.set("X-Forwarded-Proto", url.protocol.replace(":", ""));

  const cleanedCookie = stripProxyCookie(request.headers.get("Cookie"));
  if (cleanedCookie) {
    reqHeaders.set("Cookie", cleanedCookie);
  } else {
    reqHeaders.delete("Cookie");
  }

  const fetchInit = {
    method: request.method,
    headers: reqHeaders,
    redirect: "manual",
  };

  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    fetchInit.body = request.body;
    fetchInit.duplex = "half";
  }

  let upstreamRes;
  try {
    upstreamRes = await fetch(upstreamUrl, fetchInit);
  } catch {
    return json({ error: "Bad gateway: upstream tunnel unreachable" }, 502);
  }

  if (upstreamRes.status === 101 || upstreamRes.webSocket) {
    return upstreamRes;
  }

  const resHeaders = new Headers(upstreamRes.headers);

  if (resHeaders.has("Location")) {
    const rewritten = rewriteLocation(
      resHeaders.get("Location"),
      url,
      upstreamTarget,
      tunnel,
      isSubdomain,
    );
    resHeaders.set("Location", rewritten);
  }

  const contentType = (resHeaders.get("Content-Type") || "").toLowerCase();
  if (isExplicitPathPrefix && contentType.includes("text/html")) {
    resHeaders.append(
      "Set-Cookie",
      `${COOKIE_NAME}=${tunnel.key}; Path=/; HttpOnly; SameSite=Lax`,
    );
  }

  const isNullBody =
    NULL_BODY_STATUSES.has(upstreamRes.status) ||
    request.method.toUpperCase() === "HEAD";

  if (isNullBody && upstreamRes.body && typeof upstreamRes.body.cancel === "function") {
    upstreamRes.body.cancel().catch(() => {});
  }

  return new Response(isNullBody ? null : upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: resHeaders,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    // Management CORS preflight
    if (
      method === "OPTIONS" &&
      (pathname === "/_health" ||
        pathname === "/_u" ||
        pathname.startsWith("/_u/") ||
        (pathname === "/" && !detectSubdomainKey(url.hostname, env)))
    ) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Health check
    if (pathname === "/_health") {
      if (method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
      }
      return json({ ok: true, service: "cloudflaredjs-worker" });
    }

    // Create / upsert via POST /_u
    if (pathname === "/_u") {
      if (method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      return handleUpsert(request, url, env);
    }

    // Management routes for /_u/:key
    if (pathname.startsWith("/_u/")) {
      const key = pathname.slice(4);
      if (key.includes("/") || !isValidKey(key)) {
        return json(
          { error: "Invalid key. Use 1-64 characters matching [a-zA-Z0-9_-]." },
          400,
        );
      }

      if (method === "GET") {
        const tunnel = await getTunnel(env, key);
        if (!tunnel) return json({ error: "Tunnel not found" }, 404);
        return json(tunnel);
      }

      if (method === "PUT") {
        return handleUpsert(request, url, env, key);
      }

      if (method === "DELETE") {
        if (!isAuthorized(request, url, env)) {
          return json({ error: "Unauthorized" }, 401);
        }
        const deleted = await deleteTunnel(env, key);
        if (!deleted) return json({ error: "Tunnel not found" }, 404);
        return json({ ok: true, key });
      }

      return json({ error: "Method not allowed" }, 405);
    }

    // Root route when not accessed via a tunnel subdomain
    const subdomainKey = detectSubdomainKey(url.hostname, env);
    if (method === "GET" && pathname === "/" && !subdomainKey) {
      if (url.searchParams.has("key")) {
        const key = url.searchParams.get("key");
        if (!isValidKey(key)) {
          return json(
            {
              error:
                "Invalid key. Use 1-64 characters matching [a-zA-Z0-9_-].",
            },
            400,
          );
        }
        if (url.searchParams.has("url")) {
          return handleUpsert(request, url, env, key);
        }
        const tunnel = await getTunnel(env, key);
        if (!tunnel) return json({ error: "Tunnel not found" }, 404);
        return json(tunnel);
      }

      return json({
        service: "cloudflaredjs-worker",
        endpoints: {
          health: "GET /_health",
          get: "GET /_u/:key",
          put: "PUT /_u/:key",
          post: "POST /_u",
          delete: "DELETE /_u/:key",
          legacy: "GET /?key=<key>[&url=<https_url>]",
          proxy: "/<key>/<subpath>",
        },
      });
    }

    // Reverse proxy (subdomain, explicit /<key>, or cookie/referer fallback)
    const resolved = await resolveTunnelForRequest(request, url, env);
    if (!resolved) {
      return json({ error: "Tunnel not found" }, 404);
    }

    return proxyRequest(request, url, resolved);
  },
};
