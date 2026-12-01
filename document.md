# cloudflaredjs — Technical Architecture & Reference

This document details the internal mechanics of `cloudflaredjs` (`main.js`, `index.d.ts`, `bin/cli.js`) and the optional edge proxy stack (`cloudflare/`).

---

## 1. Runtime Architecture (`main.js`)

`createTunnel()` returns an isolated closure-scoped manager (`{ startCloudflared, killChild, getStatus }`). No mutable tunnel state is shared across instances.

### 1.1 Process Spawning & Log Ingestion

`spawnAndWaitForUrl()` spawns:

```text
cloudflared tunnel --url http://localhost:<port> --no-autoupdate --output json [--protocol <mode>]
```

- On POSIX (`process.platform !== 'win32'`), `cloudflared` runs in its own process group (`detached: true`) so `terminateChildProcess()` can signal `-pid` (`SIGTERM`, escalating to `SIGKILL` after 2s via an `.unref()`ed timer).
- On Windows, termination uses `taskkill /PID <pid> /T /F`.
- Both `stdout` and `stderr` are read line-by-line via `readline.createInterface`.
- Listening on `proc.on('close')` (rather than `'exit'`) ensures buffered output lines finish flushing before `lastErrorText` is inspected or recovery begins.
- When `verbose: true`, raw lines append to `./cloudflaredjs.<port>.logs.txt`.

### 1.2 Log Classification Matrix (`parseLine` & `classifyLog`)

`parseLine()` parses each line as JSON (extracting `level`, `message`, `error`, `hard_fail`, `protocol`, `suggested_protocol`, `originService`, `dest`, `type`, `connIndex`) and falls back to plain-text matching if JSON parsing fails.

`classifyLog()` maps each entry to one of four kinds:

| Classification | Matching Criteria | Runtime Effect |
| --- | --- | --- |
| **`healthy`** | `message === 'Registered tunnel connection'` or `'Switching to fallback protocol'` | Clears `transientTimer` & `transientErrorCount`; `Registered tunnel connection` also sets `hasRegisteredConnection = true` and calls `markTunnelHealthy()` (resetting `globalFaultRetries = 0`). |
| **`ignore`** | Per-request proxy fields (`originService`, `dest`, `type === 'http'`); non-fatal `precheck` / `precheck complete`; or `IGNORED_ERROR_PATTERNS` (`Incoming request ended abruptly`, `context canceled`, `Unable to reach the origin service`, `ICMP proxy`, `failed to sufficiently increase receive buffer size`, `Cannot determine default origin certificate path`, `malformed HTTP response`, `x509:`, `remote error: tls:`). | Ignored so origin/client noise never causes false tunnel restarts. |
| **`transient`** | `TRANSIENT_TUNNEL_PATTERNS` (`Retrying connection`, `Failed to dial`, `Serve tunnel error`, `Unable to establish connection`, `edge discovery: error looking up Cloudflare edge IPs`, `DialContext error`, `Failed to refresh DNS local resolver`, `timeout: handshake did not complete in time`) or JSON `level === 'error'`. | Increments `transientErrorCount`. Starts a 15s `transientTimer` to allow QUIC → HTTP/2 self-healing; escalates to `triggerRecovery()` if `transientErrorCount >= 5` or 15s elapses without a `healthy` signal. |
| **`fatal`** | `level === 'fatal'`, `hard_fail === true` (including `precheck`), `IMMEDIATE_FATAL_PATTERNS` (`Unauthorized: Tunnel not found`, `Register tunnel error`, `Unregistered tunnel connection`, `no more connections active and exiting`, `failed to request quick Tunnel`, `quick tunnel provisioning failed`, `Tunnelstore request failed`, `Error unmarshaling QuickTunnel response`, `failed to unmarshal quick Tunnel`, `Too Many Requests`, `status 429`, `error code: 1015`, `Connection terminated`, `socket: too many open files`, `Connection already registered`), or lowercase `429`/quick-tunnel unmarshal fallbacks. | Fails startup immediately (eligible for `startupRetries` if retryable) or immediately invokes `triggerRecovery()` at runtime. |

### 1.3 Generation Guards & Tracked Sleeps

- **`tunnelGeneration` counter:** Incremented at the start of `startCloudflared()`, inside `triggerRecovery()`, and inside `killChild()`. Every async continuation (`spawnAndWaitForUrl` resolve/catch, `/ready` fetch, `runPublicEdgeProbe`, `waitForInternet`, backoff sleep) compares its captured generation against `tunnelGeneration` and exits early if superseded or stopped.
- **Tracked `sleep()`:** Every `sleep(ms)` registers a cancellation callback in `activeSleeps`. `killChild()` and `startCloudflared()` call `cancelPendingSleeps()` to unblock any pending backoff or network wait immediately without leaking timers.

### 1.4 Sequential `/ready` Loop & Edge-Case Public Probing

When `autoFaultDetectionAndUpdate: true`, `startHealthCheckLoop()` schedules non-overlapping checks via chained `setTimeout` (`.unref()`ed) every `Math.max(Number(delay) || 8000, 1000)` ms:

1. **Metrics discovery:** When `cloudflared` logs `Starting metrics server on <host>:<port>/metrics`, `0.0.0.0:<port>` normalizes to `127.0.0.1:<port>` and `[::]:<port>` normalizes to `[::1]:<port>`.
2. **Startup grace:** `/ready` and public fallback probes wait until `Registered tunnel connection` is logged or `12000`ms have passed since URL detection.
3. **Local `/ready` check:** Fetches `${metricsBaseUrl}/ready` with a `3000`ms `AbortSignal.timeout`. Considered healthy if HTTP `200` and (`readyConnections` is absent or `> 0`). Sends zero traffic to `trycloudflare.com` or the local origin server.
4. **Public fallback probe (`runPublicEdgeProbe`):** Runs `HEAD <tunnelUrl>` (`10000`ms timeout) only when:
   - `/ready` fails twice consecutively (`consecutiveReadyFailures >= 2`), or
   - no `metricsBaseUrl` was reported, or
   - `publicCheckIntervalMs > 0` and at least `publicCheckIntervalMs` (default `60000`ms) elapsed since the last probe.
5. **`isLocalPortOpen` disambiguation:**
   - HTTP `530` (Error `1033`) → immediate `triggerRecovery()`.
   - HTTP `502` or `503` → probes `127.0.0.1:<port>` and `::1:<port>` in parallel via `net.Socket` (`1500`ms timeout). Triggers recovery **only** if the local origin port is listening; otherwise keeps the tunnel alive.
   - Network/fetch error → tolerates `3` consecutive failures if `/ready` was healthy, otherwise `1`.

### 1.5 Network Wait & Bounded Exponential Backoff

- **`waitForInternet()`:** Resolves `trycloudflare.com` via `node:dns/promises`. If offline, enters `'waiting-network'`, emits `network_down`, and polls DNS every `Math.max(Number(delay) || 8000, 2000)` ms without consuming `afterFaultRetries` or `startupRetries`. Emits `network_restored` on recovery.
- **Runtime recovery backoff (`triggerRecovery`):**
  - `baseWaitMs = Math.max(Number(delay) || 8000, 1000)`
  - Rate-limited (`429`, `too many requests`, `tunnelstore request failed`, `error code: 1015`, `error unmarshaling quicktunnel response`): `exponent = min(globalFaultRetries, 4)`
  - Standard faults: `exponent = min(max(0, globalFaultRetries - 1), 3)`
  - Delay: `min(baseWaitMs * 2^exponent, 60000)` ms.
  - Note: `markTunnelHealthy()` resets `globalFaultRetries = 0` once a rotated tunnel proves healthy.
- **Startup retry backoff (`startCloudflared`):**
  - Retries `isRetryableStartupError` (`429`/rate limits, `failed to request quick tunnel`, `failed to unmarshal quick tunnel`, startup timeout) up to `startupRetries` times (`min(3, afterFaultRetries)` by default when `autoFaultDetectionAndUpdate: true`, else `0`).
  - Delay: `min(clamp(Number(delay) || 8000, 2000, 8000) * 2^attempt, 30000)` ms.

---

## 2. CLI Architecture (`bin/cli.js`)

- Parses `--flag=value`, `--flag value`, bare `--publish`, `-p <port>`, `-h`/`--help`, `-v`/`--version`, `--verbose`, `--json`, `--stable`, and `--` positional separators.
- Rejects unknown flags, values on boolean flags (`--json=false`, `--stable=true`), empty numeric strings (`--delay=`), invalid ports (`1`–`65535`), invalid `--publish` URLs (must be `http:`/`https:`), and `--key` without `--publish` or `--stable`.
- **Publish defaults & key derivation:**
  - `--stable`, bare `--publish`, and `--publish=default` resolve to `CFJS_PUBLISH_URL` (default `https://cfjs.sanpro.workers.dev`) and emit Pages links under `CFJS_PAGES_URL` (default `https://cfdjs.pages.dev`, overridable via `CFJS_PAGES_URL` or custom domain).
  - When `--key` is omitted, `deriveDefaultKey(port)` generates `<cwd-basename>-<port>` sanitized to `^[a-zA-Z0-9_-]{1,64}$` (falling back to `cfjs-<port>` if invalid or reserved `_u`/`_health`). Explicit `--key` values undergo the same regex and reserved-key checks.
- When `--json` is enabled, emits all tunnel lifecycle events plus `published` (`{ url, key, endpoint, proxyUrl, pagesUrl, status }`), `publish_error`, `exec_error`, `hook_error`, and `fatal` events as NDJSON to `stdout`, redirecting `--exec` child `stdout`/`stderr` to `stderr`.
- Serializes `--publish` (`PUT <workerUrl>/_u/<key>`) and `--exec` hooks through `hookQueue` so initial and rotated URLs never race out of order.
- Handles `SIGINT`/`SIGTERM` by terminating any active `--exec` child, calling `tunnel.killChild()`, and exiting with code `0`.

---

## 3. Cloudflare Worker Internals (`cloudflare/worker/`)

### 3.1 D1 Schema (`cloudflare/schema.sql`)

```sql
CREATE TABLE IF NOT EXISTS tunnels (
  key TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

### 3.2 Isolate Cache & Consistency

- In-memory `Map` caches `{ url, updatedAt, expiresAt }` per isolate with `CACHE_TTL_MS = 3000`.
- `PUT /_u/:key`, `POST /_u`, and legacy `GET /?key=<key>&url=<url>` immediately refresh the isolate cache entry (`upsertTunnel`).
- `DELETE /_u/:key` and D1 read misses delete the key from the cache (`deleteTunnel` / `getTunnel`).

### 3.3 Validation & Auth

- Keys must match `^[a-zA-Z0-9_-]{1,64}$` and cannot be reserved (`_u`, `_health`).
- `normalizeHttpsUrl()` requires `https:`, rejects embedded `username`/`password`, and strips trailing slashes from the pathname.
- When `env.API_TOKEN` is configured, `isAuthorized()` compares `Authorization: Bearer <token>` or `?token=<token>` using constant-time `timingSafeEqual`. Read routes (`GET /_u/:key`, `GET /?key=<key>`, and proxy requests) remain public.

### 3.4 Management Endpoints

- `GET /_health` → `{ ok: true, service: "cloudflaredjs-worker" }`
- `GET /` (non-subdomain) → service endpoint directory JSON (or legacy `?key=` get/upsert)
- `GET /_u/:key` → `{ key, url, updatedAt }` (`404` if missing)
- `PUT /_u/:key` → upsert `{ url }` (`401` if `API_TOKEN` fails)
- `POST /_u` → upsert `{ key, url }` (`401` if `API_TOKEN` fails)
- `DELETE /_u/:key` → delete record (`401` if `API_TOKEN` fails, `404` if missing)
- CORS preflight (`OPTIONS`) and `Access-Control-Allow-Origin: *` are applied on management responses.

### 3.5 Reverse Proxy Routing, Redirects & WebSockets

`resolveTunnelForRequest()` resolves the target tunnel in priority order:

1. **Subdomain routing (`detectSubdomainKey`):** Matches `<key>.<BASE_DOMAIN>` when `env.BASE_DOMAIN` is set, or `<key>.*.*` (`>= 3` labels) on custom domains (explicitly ignoring `localhost`, IPv4 addresses, `.workers.dev`, and `.pages.dev`). Forwards full `url.pathname`.
2. **Explicit path prefix (`/<key>` or `/<key>/...`):** Strips `/<key>` before forwarding upstream. When returning `text/html`, sets `Set-Cookie: __cfjs_key=<key>; Path=/; HttpOnly; SameSite=Lax`.
3. **`Referer` fallback:** If a same-host `Referer` path starts with `/<key>`, routes root-relative assets (e.g. `/_next/...`, `/assets/...`) to that tunnel.
4. **Cookie fallback:** Uses `__cfjs_key` cookie when present. `stripProxyCookie()` removes `__cfjs_key` before sending `Cookie` to the upstream origin so upstream sessions are untouched.

`proxyRequest()` forwards with:

- `Host` set to the upstream `trycloudflare.com` host, plus `X-Forwarded-Host` and `X-Forwarded-Proto`.
- `redirect: "manual"` with `rewriteLocation()`:
  - Rewrites root-relative redirects (`/login` → `/<key>/login` in path-prefix mode, unchanged in subdomain mode).
  - Rewrites absolute (`http:`/`https:`) and protocol-relative (`//...`) redirects matching the upstream `trycloudflare.com` host back to `requestUrl.origin` (stripping any `tunnel.url` base path).
  - Leaves external OAuth/third-party URLs and relative paths (`step2`) untouched.
- `101` Switching Protocols / WebSockets: returns `upstreamRes` directly whenever `upstreamRes.status === 101 || upstreamRes.webSocket` before header cloning or body wrapping, preserving WebSocket/HMR upgrades.
- Null-body safety: cancels upstream body and passes `null` for `204`, `205`, `304`, and `HEAD` requests to avoid `Response` constructor errors.

---

## 4. Cloudflare Pages Internals (`cloudflare/pages/index.html`)

- **Project configuration:** `cloudflare/pages/wrangler.jsonc` sets `name: "cfdjs"` (serving at `https://cfdjs.pages.dev`, overridable via `CFJS_PAGES_URL` or a custom domain), and `cloudflare/scripts/deploy.mjs` falls back to `CF_PAGES_PROJECT || pagesConfig.name || "cfdjs"`.
- **Dual view (`/` landing vs `body.tunnel-mode`):** When `resolveKey()` returns `null`, `index.html` renders the `#landing` SEO page (with canonical/OG/Twitter tags, `SoftwareApplication` JSON-LD, and a quick-open key form) alongside `robots.txt`, `sitemap.xml`, and a commented `<meta name="google-site-verification" content="YOUR_GSC_VERIFICATION_TOKEN" />` placeholder. When a valid key is present, it adds `body.tunnel-mode`, hides `#landing`, and activates the fullscreen `<iframe>` viewer.
- **Key resolution (`resolveKey`):** `?k=` or `?key=` query param → `#<key>` hash → first pathname segment (ignoring `index.html`), rejecting `_u` and `_health`.
- **Worker URL resolution (`resolveWorkerUrl`):** `?api=<url>` query param → `fetch("/config.json", { cache: "no-store" })` guarded by `content-type.includes("json")` (so SPA HTML fallbacks never throw JSON parse errors) → built-in `https://cfjs.sanpro.workers.dev` fallback.
- **Polling (`syncTunnel`):** Polls `GET <workerUrl>/_u/<key>` every `10000` ms using a `syncing` re-entrancy guard and `finally` rescheduling (`scheduleNextPoll()`).
- **Safe URL & reload:** Validates `data.url` via `sanitizeHttpUrl()` (`http:`/`https:`, no credentials). In `?mode=proxy`, loads `<workerUrl>/<key>`; on URL rotation in proxy mode, resets `frame.src = "about:blank"` and reassigns on `requestAnimationFrame` to force a fresh iframe load.

---

## 5. Shared Publish Helper (`lib/publish.js`) & Vite Plugin (`vite.js` / `vite.d.ts`)

### 5.1 Shared Publish Utilities (`lib/publish.js`)

Shared by both `bin/cli.js` and `vite.js`:

- Exports `DEFAULT_PUBLISH_URL` (`CFJS_PUBLISH_URL` / `https://cfjs.sanpro.workers.dev`), `DEFAULT_PAGES_URL` (`CFJS_PAGES_URL` / `https://cfdjs.pages.dev`), `KEY_RE`, and `RESERVED_KEYS` (`_u`, `_health`).
- `normalizePublishUrl(raw, { flagName })`: accepts `true` or `'default'` (resolves to `DEFAULT_PUBLISH_URL`) or a valid `http:`/`https:` URL with trailing slashes stripped.
- `validateKey(raw, { flagName })` and `deriveDefaultKey(port, cwd)`: enforces `^[a-zA-Z0-9_-]{1,64}$` (excluding `_u`/`_health`) and derives `<dir>-<port>` from `cwd` when `--key`/`options.key` is omitted.
- `publishTunnelUrl({ endpoint, workerUrl, key, url, token, pagesUrl })`: sends `PUT <base>/_u/<key>` with optional `Authorization: Bearer <token>` (`10000`ms timeout) and returns `{ ok, url, key, endpoint, proxyUrl, pagesUrl, status }`.

### 5.2 Vite Plugin (`cloudflaredjs/vite`)

Exported via `"./vite"` in `package.json` (`vite.js` + `vite.d.ts`):

- **`cloudflaredTunnel(options)`:** Sets `apply: 'serve'` so production builds (`vite build`) never spawn a tunnel (while `vite preview` attaches when `preview: true` is set); returns a no-op `{ name: 'cloudflaredjs', apply: 'serve' }` plugin when `options.enabled === false`.
- **`config(userConfig)` merging:**
  - Uses `mergeAllowedHosts(existingAllowedHosts)` when `configureAllowedHosts !== false` to append `.trycloudflare.com` (and the `publish` hostname when publishing is enabled) without duplicates—patching `server.allowedHosts` (when not `true`), and `preview.allowedHosts` as well when `preview: true` (and not `true`).
  - When `configureHmr !== false`, `userConfig.server?.hmr !== false`, and `hmr.clientPort` is unset, merges `server.hmr.clientPort = 443`.
- **`configureServer(server)` & `configurePreviewServer(server)` via `attachTunnelToServer(server)`:**
  - `configureServer(server)` always attaches to Vite's dev server; `configurePreviewServer(server)` attaches when `options.preview === true`.
  - Starts once `server.httpServer` is listening (`httpServer.address().port`), passes `port`, `autoFaultDetectionAndUpdate: true`, `onEvent`, and passthrough `StartOptions` to `createTunnel().startCloudflared(...)`.
  - Serializes publishing and `onUrl` callbacks via `hookQueue` on initial start and `successCallback` rotations; forwards startup, publish, and `faultCallback` errors to Vite's logger and `onError`.
  - Hooks `httpServer.once('close', stopTunnel)` and wraps `server.close` so `tunnel.killChild()` runs idempotently when Vite stops.

---

## 6. TypeScript Definitions (`index.d.ts` & `vite.d.ts`)

```ts
export type TunnelProtocol = 'auto' | 'quic' | 'http2';

export type TunnelState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'reconnecting'
  | 'waiting-network'
  | 'failed'
  | 'stopped';

export type TunnelEventType =
  | 'started'
  | 'url_updated'
  | 'error'
  | 'fault'
  | 'network_down'
  | 'network_restored'
  | 'stopped';

export interface TunnelFaultInfo {
  message: string;
  retries: number;
}

export interface TunnelEvent {
  type: TunnelEventType;
  time: string;
  port: number | null;
  url: string | null;
  previousUrl: string | null;
  status: TunnelState;
  error?: string;
  retries?: number;
  startupAttempt?: number;
}

export interface TunnelStatus {
  status: TunnelState;
  port: number | null;
  url: string | null;
  previousUrl: string | null;
  protocol: string | null;
  lastError: string | null;
  restartCount: number;
  updatedAt: string | null;
}

export interface StartOptions {
  port: number;
  verbose?: boolean;
  autoFaultDetectionAndUpdate?: boolean;
  successCallback?: (url: string) => void;
  faultCallback?: (info: TunnelFaultInfo) => void;
  onEvent?: (event: TunnelEvent) => void;
  delay?: number;
  afterFaultRetries?: number;
  startupTimeoutMs?: number;
  startupMaxLines?: number;
  startupRetries?: number;
  publicCheckIntervalMs?: number;
  cloudflaredPath?: string;
  protocol?: TunnelProtocol;
}

export interface TunnelInstance {
  startCloudflared(options: StartOptions): Promise<string>;
  killChild(): void;
  getStatus(): TunnelStatus;
}

export function createTunnel(): TunnelInstance;
```

```ts
// cloudflaredjs/vite (vite.d.ts)
export interface TunnelUrlInfo {
  url: string;
  key?: string;
  proxyUrl?: string;
  pagesUrl?: string;
}

export interface CloudflaredViteOptions {
  enabled?: boolean;
  stable?: boolean;
  publish?: boolean | string;
  key?: string;
  token?: string;
  pagesUrl?: string;
  configureAllowedHosts?: boolean;
  configureHmr?: boolean;
  preview?: boolean;
  verbose?: boolean;
  delay?: number;
  afterFaultRetries?: number;
  startupTimeoutMs?: number;
  startupMaxLines?: number;
  startupRetries?: number;
  publicCheckIntervalMs?: number;
  cloudflaredPath?: string;
  protocol?: TunnelProtocol;
  onUrl?: (info: TunnelUrlInfo) => void;
  onError?: (err: unknown) => void;
  onEvent?: (event: TunnelEvent) => void;
}

export interface VitePreviewConfig {
  allowedHosts?: string[] | true;
  [key: string]: unknown;
}

export interface ViteUserConfig {
  server?: ViteServerConfig;
  preview?: VitePreviewConfig;
  [key: string]: unknown;
}

export interface CloudflaredVitePlugin {
  name: 'cloudflaredjs';
  apply: 'serve';
  config?(userConfig: ViteUserConfig): ViteUserConfig | void;
  configureServer?(server: ViteDevServer): void;
  configurePreviewServer?: (server: any) => void | Promise<void>;
}

export function cloudflaredTunnel(options?: CloudflaredViteOptions): CloudflaredVitePlugin;
export default cloudflaredTunnel;
```
