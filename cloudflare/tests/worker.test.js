import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker, { _clearCache } from "../worker/src/index.js";
import { assertExpectedAccount } from "../scripts/deploy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAGES_DIR = path.resolve(__dirname, "..", "pages");

function createMockD1() {
  const rows = new Map();
  let selectCount = 0;

  return {
    rows,
    get selectCount() {
      return selectCount;
    },
    resetStats() {
      selectCount = 0;
    },
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes("SELECT") && sql.includes("FROM tunnels")) {
                selectCount += 1;
                const key = args[0];
                return rows.get(key) ?? null;
              }
              throw new Error(`Unexpected SQL first(): ${sql}`);
            },
            async run() {
              if (sql.includes("INSERT INTO tunnels")) {
                const [key, url, updatedAt] = args;
                rows.set(key, { key, url, updated_at: updatedAt });
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.includes("DELETE FROM tunnels")) {
                const [key] = args;
                const existed = rows.delete(key);
                return { success: true, meta: { changes: existed ? 1 : 0 } };
              }
              throw new Error(`Unexpected SQL run(): ${sql}`);
            },
          };
        },
      };
    },
  };
}

function makeEnv(overrides = {}) {
  return {
    DB: createMockD1(),
    ...overrides,
  };
}

test.beforeEach(() => {
  _clearCache();
});

test("GET /_health and GET / return service metadata", async () => {
  const env = makeEnv();

  const healthRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_health"),
    env,
  );
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), {
    ok: true,
    service: "cloudflaredjs-worker",
  });

  const rootRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/"),
    env,
  );
  assert.equal(rootRes.status, 200);
  const rootJson = await rootRes.json();
  assert.equal(rootJson.service, "cloudflaredjs-worker");
  assert.ok(rootJson.endpoints.proxy);
});

test("PUT /_u/:key, GET /_u/:key, POST /_u, DELETE /_u/:key, and legacy GET /?key=", async () => {
  const env = makeEnv();

  // Missing key returns 404
  const missingRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/app1"),
    env,
  );
  assert.equal(missingRes.status, 404);

  // PUT /_u/:key creates record
  const putRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/app1", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://one.trycloudflare.com/" }),
    }),
    env,
  );
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json();
  assert.equal(putJson.ok, true);
  assert.equal(putJson.key, "app1");
  assert.equal(putJson.url, "https://one.trycloudflare.com");
  assert.equal(typeof putJson.updatedAt, "number");

  // GET /_u/:key returns record with CORS header
  const getRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/app1"),
    env,
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("Access-Control-Allow-Origin"), "*");
  const getJson = await getRes.json();
  assert.equal(getJson.url, "https://one.trycloudflare.com");

  // POST /_u upserts another key
  const postRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: "app2",
        url: "https://two.trycloudflare.com",
      }),
    }),
    env,
  );
  assert.equal(postRes.status, 200);
  assert.equal((await postRes.json()).key, "app2");

  // Legacy GET /?key=app2&url=... and GET /?key=app2
  const legacySetRes = await worker.fetch(
    new Request(
      "https://cfjs.sanpro.workers.dev/?key=app2&url=https://two-new.trycloudflare.com",
    ),
    env,
  );
  assert.equal(legacySetRes.status, 200);
  const legacyGetRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/?key=app2"),
    env,
  );
  assert.equal(legacyGetRes.status, 200);
  assert.equal(
    (await legacyGetRes.json()).url,
    "https://two-new.trycloudflare.com",
  );

  // DELETE /_u/:key removes record
  const delRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/app1", {
      method: "DELETE",
    }),
    env,
  );
  assert.equal(delRes.status, 200);

  const afterDelRes = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/app1"),
    env,
  );
  assert.equal(afterDelRes.status, 404);
});

test("API_TOKEN protects write and delete endpoints", async () => {
  const env = makeEnv({ API_TOKEN: "super-secret-token" });

  // Unauthenticated PUT -> 401
  const noAuthPut = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/sec", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://sec.trycloudflare.com" }),
    }),
    env,
  );
  assert.equal(noAuthPut.status, 401);

  // Wrong token -> 401
  const badAuthPut = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/sec", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ url: "https://sec.trycloudflare.com" }),
    }),
    env,
  );
  assert.equal(badAuthPut.status, 401);

  // Legacy GET /?key=&url= without token -> 401
  const badLegacy = await worker.fetch(
    new Request(
      "https://cfjs.sanpro.workers.dev/?key=sec&url=https://sec.trycloudflare.com",
    ),
    env,
  );
  assert.equal(badLegacy.status, 401);

  // Valid Bearer token -> 200
  const goodAuthPut = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/sec", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer super-secret-token",
      },
      body: JSON.stringify({ url: "https://sec.trycloudflare.com" }),
    }),
    env,
  );
  assert.equal(goodAuthPut.status, 200);

  // Public GET /_u/:key still works without token
  const publicGet = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/sec"),
    env,
  );
  assert.equal(publicGet.status, 200);

  // Query token works for DELETE
  const noAuthDel = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/sec", {
      method: "DELETE",
    }),
    env,
  );
  assert.equal(noAuthDel.status, 401);

  const queryAuthDel = await worker.fetch(
    new Request(
      "https://cfjs.sanpro.workers.dev/_u/sec?token=super-secret-token",
      { method: "DELETE" },
    ),
    env,
  );
  assert.equal(queryAuthDel.status, 200);
});

test("validates key and https url", async () => {
  const env = makeEnv();

  const badKeys = ["bad.key", "bad key", "_u", "_health", "a".repeat(65)];
  for (const key of badKeys) {
    const res = await worker.fetch(
      new Request(`https://cfjs.sanpro.workers.dev/_u/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://ok.trycloudflare.com" }),
      }),
      env,
    );
    assert.equal(res.status, 400, `Expected 400 for key "${key}"`);
  }

  const badUrls = [
    "http://insecure.trycloudflare.com",
    "javascript:alert(1)",
    "not-a-url",
    "ftp://files.example.com",
    "https://user:pass@example.com",
    "",
  ];
  for (const url of badUrls) {
    const res = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/_u/validkey", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      }),
      env,
    );
    assert.equal(res.status, 400, `Expected 400 for url "${url}"`);
  }
});

test("path proxy, HTML __cfjs_key cookie, cookie/Referer asset fallback, and WebSocket headers", async () => {
  const env = makeEnv();
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/myapp", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://fast-cat.trycloudflare.com" }),
    }),
    env,
  );

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init.headers), method: init.method });
    const reqUrl = new URL(String(input));
    if (reqUrl.pathname === "/") {
      return new Response("<html><body>Hi</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return new Response(JSON.stringify({ path: reqUrl.pathname, q: reqUrl.search }), {
      status: 201,
      headers: {
        "Content-Type": "application/json",
        "X-Upstream": "true",
      },
    });
  };

  try {
    // 1. Explicit /<key> HTML request sets __cfjs_key cookie
    const htmlRes = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp"),
      env,
    );
    assert.equal(htmlRes.status, 200);
    assert.equal(
      htmlRes.headers.get("Set-Cookie"),
      "__cfjs_key=myapp; Path=/; HttpOnly; SameSite=Lax",
    );
    assert.equal(calls[0].url, "https://fast-cat.trycloudflare.com/");
    assert.equal(calls[0].headers.get("Host"), "fast-cat.trycloudflare.com");
    assert.equal(
      calls[0].headers.get("X-Forwarded-Host"),
      "cfjs.sanpro.workers.dev",
    );
    assert.equal(calls[0].headers.get("X-Forwarded-Proto"), "https");

    // 2. Explicit /<key>/<subpath>?x=1 strips /<key> and preserves status/headers
    const subRes = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp/hello?x=1", {
        headers: { Upgrade: "websocket" },
      }),
      env,
    );
    assert.equal(subRes.status, 201);
    assert.equal(subRes.headers.get("X-Upstream"), "true");
    assert.equal(calls[1].url, "https://fast-cat.trycloudflare.com/hello?x=1");
    assert.equal(calls[1].headers.get("Upgrade"), "websocket");

    // 3. Root-relative asset resolved via __cfjs_key cookie (and strips __cfjs_key from upstream Cookie)
    const cookieAssetRes = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/_next/static/chunk.js", {
        headers: { Cookie: "__cfjs_key=myapp; session=abc" },
      }),
      env,
    );
    assert.equal(cookieAssetRes.status, 201);
    assert.equal(
      calls[2].url,
      "https://fast-cat.trycloudflare.com/_next/static/chunk.js",
    );
    assert.equal(calls[2].headers.get("Cookie"), "session=abc");

    // 4. Root-relative asset resolved via Referer header
    const refererAssetRes = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/api/data?v=2", {
        headers: { Referer: "https://cfjs.sanpro.workers.dev/myapp/dashboard" },
      }),
      env,
    );
    assert.equal(refererAssetRes.status, 201);
    assert.equal(calls[3].url, "https://fast-cat.trycloudflare.com/api/data?v=2");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("subdomain routing works with BASE_DOMAIN and generic custom domains, ignoring workers.dev", async () => {
  const env = makeEnv({ BASE_DOMAIN: "t.example.com" });
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/demo", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://demo-tunnel.trycloudflare.com" }),
    }),
    env,
  );

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    calls.push(String(input));
    return new Response("ok", { status: 200 });
  };

  try {
    // Subdomain request with BASE_DOMAIN proxies with zero path prefix
    const subRes = await worker.fetch(
      new Request("https://demo.t.example.com/assets/app.js?v=1"),
      env,
    );
    assert.equal(subRes.status, 200);
    assert.equal(calls[0], "https://demo-tunnel.trycloudflare.com/assets/app.js?v=1");

    // Root path on subdomain also proxies to upstream /
    const subRootRes = await worker.fetch(
      new Request("https://demo.t.example.com/"),
      env,
    );
    assert.equal(subRootRes.status, 200);
    assert.equal(calls[1], "https://demo-tunnel.trycloudflare.com/");

    // Generic >=3 label custom domain without BASE_DOMAIN
    const envNoBase = makeEnv();
    envNoBase.DB.rows.set("demo", {
      key: "demo",
      url: "https://demo-tunnel.trycloudflare.com",
      updated_at: Date.now(),
    });
    const genericRes = await worker.fetch(
      new Request("https://demo.custom.io/ping"),
      envNoBase,
    );
    assert.equal(genericRes.status, 200);
    assert.equal(calls[2], "https://demo-tunnel.trycloudflare.com/ping");

    // workers.dev host does NOT trigger subdomain routing
    const workersDevRes = await worker.fetch(
      new Request("https://demo.sanpro.workers.dev/"),
      envNoBase,
    );
    assert.equal(workersDevRes.status, 200);
    const info = await workersDevRes.json();
    assert.equal(info.service, "cloudflaredjs-worker");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("in-memory D1 cache reduces queries and invalidates immediately on PUT/DELETE", async () => {
  const env = makeEnv();

  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://v1.trycloudflare.com" }),
    }),
    env,
  );
  env.DB.resetStats();

  // First GET hits cache populated by PUT (0 D1 selects)
  const res1 = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached"),
    env,
  );
  assert.equal((await res1.json()).url, "https://v1.trycloudflare.com");
  assert.equal(env.DB.selectCount, 0);

  // Clear cache to verify D1 miss populates cache once across multiple reads
  _clearCache();
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached"),
    env,
  );
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached"),
    env,
  );
  assert.equal(env.DB.selectCount, 1);

  // PUT updates URL and immediately refreshes cache
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://v2.trycloudflare.com" }),
    }),
    env,
  );

  const res2 = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached"),
    env,
  );
  assert.equal((await res2.json()).url, "https://v2.trycloudflare.com");
  assert.equal(env.DB.selectCount, 1);

  // DELETE immediately invalidates cache
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached", {
      method: "DELETE",
    }),
    env,
  );
  const res3 = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cached"),
    env,
  );
  assert.equal(res3.status, 404);
});

test("redirect Location rewriting uses redirect: manual and preserves path-prefix and subdomain routing", async () => {
  const env = makeEnv({ BASE_DOMAIN: "t.example.com" });
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/myapp", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://fast-cat.trycloudflare.com" }),
    }),
    env,
  );

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), redirect: init.redirect });
    const reqUrl = new URL(String(input));
    const locationMap = {
      "/root-rel": "/login?next=%2F",
      "/abs-same": "https://fast-cat.trycloudflare.com/dashboard?tab=1#top",
      "/abs-http": "http://fast-cat.trycloudflare.com/secure-me",
      "/proto-rel": "//fast-cat.trycloudflare.com/auth",
      "/external": "https://accounts.google.com/o/oauth2/auth",
      "/rel-step": "step2",
    };
    const location = locationMap[reqUrl.pathname] || "/";
    return new Response(null, {
      status: 302,
      headers: { Location: location },
    });
  };

  try {
    const r1 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp/root-rel"),
      env,
    );
    assert.equal(r1.status, 302);
    assert.equal(calls[0].redirect, "manual");
    assert.equal(r1.headers.get("Location"), "/myapp/login?next=%2F");

    const r2 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp/abs-same"),
      env,
    );
    assert.equal(
      r2.headers.get("Location"),
      "https://cfjs.sanpro.workers.dev/myapp/dashboard?tab=1#top",
    );

    const r3 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp/abs-http"),
      env,
    );
    assert.equal(
      r3.headers.get("Location"),
      "https://cfjs.sanpro.workers.dev/myapp/secure-me",
    );

    const r4 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp/proto-rel"),
      env,
    );
    assert.equal(
      r4.headers.get("Location"),
      "https://cfjs.sanpro.workers.dev/myapp/auth",
    );

    const r5 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp/external"),
      env,
    );
    assert.equal(
      r5.headers.get("Location"),
      "https://accounts.google.com/o/oauth2/auth",
    );

    const r6 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/myapp/rel-step"),
      env,
    );
    assert.equal(r6.headers.get("Location"), "step2");

    // Subdomain mode keeps root-relative and rewrites upstream origin to subdomain origin
    const subRel = await worker.fetch(
      new Request("https://myapp.t.example.com/root-rel"),
      env,
    );
    assert.equal(subRel.headers.get("Location"), "/login?next=%2F");

    const subAbs = await worker.fetch(
      new Request("https://myapp.t.example.com/abs-same"),
      env,
    );
    assert.equal(
      subAbs.headers.get("Location"),
      "https://myapp.t.example.com/dashboard?tab=1#top",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("null-body statuses (204, 304, HEAD) and WebSocket 101 passthrough do not throw", async () => {
  const env = makeEnv();
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/wsapp", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://ws-tunnel.trycloudflare.com" }),
    }),
    env,
  );

  const mockWs = { accept() {}, send() {} };
  const upstream101 = {
    status: 101,
    statusText: "Switching Protocols",
    headers: new Headers({ Upgrade: "websocket", Connection: "Upgrade" }),
    webSocket: mockWs,
    body: null,
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const reqUrl = new URL(String(input));
    if (reqUrl.pathname === "/no-content") {
      return {
        status: 204,
        statusText: "No Content",
        headers: new Headers({ "X-Empty": "yes" }),
        body: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
      };
    }
    if (reqUrl.pathname === "/not-modified") {
      return {
        status: 304,
        statusText: "Not Modified",
        headers: new Headers({ ETag: '"abc"' }),
        body: null,
      };
    }
    if (init.method === "HEAD") {
      return {
        status: 200,
        statusText: "OK",
        headers: new Headers({ "Content-Length": "42" }),
        body: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
      };
    }
    if (reqUrl.pathname === "/ws") {
      return upstream101;
    }
    return new Response("ok", { status: 200 });
  };

  try {
    const res204 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/wsapp/no-content"),
      env,
    );
    assert.equal(res204.status, 204);
    assert.equal(res204.headers.get("X-Empty"), "yes");
    assert.equal(res204.body, null);

    const res304 = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/wsapp/not-modified"),
      env,
    );
    assert.equal(res304.status, 304);
    assert.equal(res304.headers.get("ETag"), '"abc"');
    assert.equal(res304.body, null);

    const resHead = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/wsapp/file.js", {
        method: "HEAD",
      }),
      env,
    );
    assert.equal(resHead.status, 200);
    assert.equal(resHead.headers.get("Content-Length"), "42");
    assert.equal(resHead.body, null);

    const resWs = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/wsapp/ws", {
        headers: { Upgrade: "websocket" },
      }),
      env,
    );
    assert.equal(resWs, upstream101);
    assert.equal(resWs.status, 101);
    assert.equal(resWs.webSocket, mockWs);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("multi-cookie stripping, Set-Cookie preservation, management 405, legacy auth, and 502 on upstream failure", async () => {
  const env = makeEnv({ API_TOKEN: "secret-123" });
  await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u/cookies", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-123",
      },
      body: JSON.stringify({ url: "https://cookie-app.trycloudflare.com" }),
    }),
    env,
  );

  // Legacy GET /?key=...&url=... rejects bad token and accepts valid query token
  const legacyBad = await worker.fetch(
    new Request(
      "https://cfjs.sanpro.workers.dev/?key=cookies&url=https://cookie-app.trycloudflare.com&token=wrong",
    ),
    env,
  );
  assert.equal(legacyBad.status, 401);
  assert.equal(legacyBad.headers.get("Access-Control-Allow-Origin"), "*");

  const legacyGood = await worker.fetch(
    new Request(
      "https://cfjs.sanpro.workers.dev/?key=cookies&url=https://cookie-app.trycloudflare.com&token=secret-123",
    ),
    env,
  );
  assert.equal(legacyGood.status, 200);

  // Wrong HTTP methods on /_health and /_u return 405 JSON with CORS
  const badHealth = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_health", { method: "POST" }),
    env,
  );
  assert.equal(badHealth.status, 405);
  assert.equal(badHealth.headers.get("Access-Control-Allow-Origin"), "*");

  const badU = await worker.fetch(
    new Request("https://cfjs.sanpro.workers.dev/_u", { method: "GET" }),
    env,
  );
  assert.equal(badU.status, 405);

  const seenCookies = [];
  let shouldThrow = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (shouldThrow) {
      throw new Error("ECONNREFUSED");
    }
    seenCookies.push(new Headers(init.headers).get("Cookie"));
    const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
    headers.append("Set-Cookie", "upstream_sess=xyz; Path=/; HttpOnly");
    return new Response("<html>ok</html>", { status: 200, headers });
  };

  try {
    const res = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/cookies/home", {
        headers: {
          Cookie:
            "theme=dark; __cfjs_key=cookies; __cfjs_key_other=keep; session=a=1=2",
        },
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(
      seenCookies[0],
      "theme=dark; __cfjs_key_other=keep; session=a=1=2",
    );

    const setCookies = res.headers.getSetCookie();
    assert.equal(setCookies.length, 2);
    assert.ok(setCookies.includes("upstream_sess=xyz; Path=/; HttpOnly"));
    assert.ok(
      setCookies.includes("__cfjs_key=cookies; Path=/; HttpOnly; SameSite=Lax"),
    );

    shouldThrow = true;
    const errRes = await worker.fetch(
      new Request("https://cfjs.sanpro.workers.dev/cookies/home"),
      env,
    );
    assert.equal(errRes.status, 502);
    assert.equal(errRes.headers.get("Access-Control-Allow-Origin"), "*");
    const errJson = await errRes.json();
    assert.match(errJson.error, /Bad gateway/i);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("deploy script account guard handles OAuth, CLOUDFLARE_API_TOKEN mode, and unconditional blocked-account checks", () => {
  // 1. OAuth mode: rejects mismatched account and empty output, accepts matching account
  assert.throws(
    () =>
      assertExpectedAccount(
        "You are logged in with an OAuth Token, associated with the email other@example.com!",
        {
          expectedAccount: "connectwithsanthoshmk",
          allowAny: false,
          hasApiToken: false,
          explicitExpectedAccount: false,
        },
      ),
    (err) => {
      assert.match(err.message, /connectwithsanthoshmk/);
      assert.match(err.message, /CLOUDFLARE_API_TOKEN/);
      assert.match(err.message, /wrangler login/);
      return true;
    },
  );

  assert.throws(
    () =>
      assertExpectedAccount("", {
        expectedAccount: "connectwithsanthoshmk",
        allowAny: false,
        hasApiToken: false,
        explicitExpectedAccount: false,
      }),
    /Cloudflare account mismatch/,
  );

  assert.doesNotThrow(() =>
    assertExpectedAccount(
      "You are logged in with an OAuth Token, associated with ConnectWithSanthoshMK@example.com",
      {
        expectedAccount: "connectwithsanthoshmk",
        allowAny: false,
        hasApiToken: false,
        explicitExpectedAccount: false,
      },
    ),
  );

  assert.doesNotThrow(() =>
    assertExpectedAccount("associated with other@example.com", {
      expectedAccount: "connectwithsanthoshmk",
      allowAny: true,
      hasApiToken: false,
      explicitExpectedAccount: false,
    }),
  );

  // 2. CLOUDFLARE_API_TOKEN mode: whoami omits email, only shows Account Name / Account ID
  assert.doesNotThrow(() =>
    assertExpectedAccount(
      "You are logged in with an API Token.\nAccount Name: Sanpro\nAccount ID: abc123def456",
      {
        expectedAccount: "connectwithsanthoshmk",
        allowAny: false,
        hasApiToken: true,
        explicitExpectedAccount: false,
      },
    ),
  );

  // With explicit CF_EXPECTED_ACCOUNT in API token mode, enforce it
  assert.throws(
    () =>
      assertExpectedAccount(
        "Account Name: Different Account\nAccount ID: abc123def456",
        {
          expectedAccount: "sanpro",
          allowAny: false,
          hasApiToken: true,
          explicitExpectedAccount: true,
        },
      ),
    /Cloudflare account mismatch/,
  );

  assert.doesNotThrow(() =>
    assertExpectedAccount(
      "Account Name: Sanpro\nAccount ID: abc123def456",
      {
        expectedAccount: "sanpro",
        allowAny: false,
        hasApiToken: true,
        explicitExpectedAccount: true,
      },
    ),
  );

  // 3. Unconditional block: grandayushpharma and 49967c1068e35a359d42a34174a8327e are ALWAYS blocked
  assert.throws(
    () =>
      assertExpectedAccount(
        "associated with the email grandayushpharma@gmail.com",
        {
          expectedAccount: "grandayushpharma",
          allowAny: true,
          hasApiToken: false,
          explicitExpectedAccount: true,
        },
      ),
    /blocked Cloudflare account/i,
  );

  assert.throws(
    () =>
      assertExpectedAccount(
        "Account Name: GrandAyushPharma\nAccount ID: 49967c1068e35a359d42a34174a8327e",
        {
          expectedAccount: "connectwithsanthoshmk",
          allowAny: true,
          hasApiToken: true,
          explicitExpectedAccount: false,
        },
      ),
    /blocked Cloudflare account/i,
  );

  assert.throws(
    () =>
      assertExpectedAccount(
        "Account Name: Personal\nAccount ID: 49967c1068e35a359d42a34174a8327e",
        {
          expectedAccount: "Personal",
          allowAny: false,
          hasApiToken: true,
          explicitExpectedAccount: true,
        },
      ),
    /blocked Cloudflare account/i,
  );
});

test("cloudflare/pages preserves iframe viewer, SEO landing page, robots.txt, and sitemap.xml", () => {
  const html = fs.readFileSync(path.join(PAGES_DIR, "index.html"), "utf8");
  const robots = fs.readFileSync(path.join(PAGES_DIR, "robots.txt"), "utf8");
  const sitemap = fs.readFileSync(path.join(PAGES_DIR, "sitemap.xml"), "utf8");

  // Preserve core iframe & URL resolution helpers
  for (const token of [
    'id="frame"',
    'id="status"',
    'id="retryBtn"',
    'id="copyBtn"',
    "function resolveKey()",
    "function resolveWorkerUrl()",
    "function sanitizeHttpUrl(",
    "https://cfjs.sanpro.workers.dev",
    'params.get("mode") === "proxy"',
    "tunnel-mode",
  ]) {
    assert.ok(html.includes(token), `Expected index.html to include ${token}`);
  }

  // XSS-safe: never assigns innerHTML
  assert.equal(html.includes("innerHTML"), false);

  // SEO landing & metadata
  assert.ok(html.includes('id="landing"'));
  assert.ok(html.includes('id="openForm"'));
  assert.ok(html.includes('<link rel="canonical" href="https://cfdjs.pages.dev/" />'));
  assert.ok(html.includes('<meta name="robots" content="index, follow" />'));
  assert.ok(html.includes('property="og:title"'));
  assert.ok(html.includes('name="twitter:card"'));
  assert.ok(
    html.includes(
      '<meta name="google-site-verification" content="_UfKaErlfCIJcLEcS64SAVPbqN0WcyQNjHoJG25D-q8" />',
    ),
  );
  assert.ok(html.includes("https://github.com/devsanthoshmk/cloudflaredjs/releases/tag/v2.0.0"));

  // Valid JSON-LD SoftwareApplication schema
  const ldMatch = html.match(
    /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
  );
  assert.ok(ldMatch, "Expected JSON-LD script block");
  const ldJson = JSON.parse(ldMatch[1]);
  assert.equal(ldJson["@type"], "SoftwareApplication");
  assert.equal(ldJson.codeRepository, "https://github.com/devsanthoshmk/cloudflaredjs");
  assert.equal(ldJson.url, "https://cfdjs.pages.dev/");

  // robots.txt & sitemap.xml
  assert.match(robots, /User-agent:\s*\*/);
  assert.match(robots, /Allow:\s*\//);
  assert.match(robots, /Sitemap:\s*https:\/\/cfdjs\.pages\.dev\/sitemap\.xml/);

  assert.match(sitemap, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(sitemap, /<loc>https:\/\/cfdjs\.pages\.dev\/<\/loc>/);
});
