# cloudflaredjs

**Self-healing Cloudflare Quick Tunnel (`trycloudflare.com`) manager, CLI, and tiny Cloudflare Workers + D1 + Pages reverse-proxy stack for Node.js and Bun.**

Expose `localhost` over HTTPS with automatic fault detection, URL rotation, WebSocket/HMR support, and an optional stable public URL—without paying for a fixed tunnel or spamming Cloudflare with polling checks.

## What It Does

`cloudflaredjs` wraps the official `cloudflared` binary (`--output json`) to turn ephemeral `https://<random>.trycloudflare.com` Quick Tunnels into reliable development and preview endpoints:

- **Programmatic API & TypeScript types** (`main.js`, `index.d.ts`) for Node.js 18+ and Bun.
- **Zero-dependency CLI** (`cloudflaredjs` / `cfjs`) with NDJSON event streaming (`--json`), `--exec` hooks, and `--publish` integration.
- **Optional Cloudflare Edge Stack** (`cloudflare/`): a tiny **Cloudflare Workers + D1** reverse proxy (`https://<worker>/<key>` or `<key>.<custom-domain>`) and a **Cloudflare Pages** auto-reloading `<iframe>` viewer (`/<key>`).

## Why Quick Tunnels Fail (and How `cloudflaredjs` Solves It)

Raw `cloudflared tunnel --url http://localhost:3000` sessions break in real-world workflows for six common reasons:

| Real-World Problem | How `cloudflaredjs` Solves It |
| --- | --- |
| **Ephemeral random URLs** change on every restart | Rotates cleanly, emits `url_updated`, runs `--exec` / `successCallback(url)`, and optionally publishes to D1 via `--publish`. |
| **Rate limits (`429`, `1015`, `Tunnelstore request failed`)** | Retries transient startup failures (`startupRetries`), backs off exponentially (`max 60s`), and avoids aggressive polling. |
| **QUIC blocked on UDP 7844** (corporate/restrictive networks) | Tolerates transient dial errors for 15s so `cloudflared` can switch `quic` → `http2` automatically, or lets you force `--protocol http2`. |
| **Silent drops & invalidated tunnels** (`Unauthorized: Tunnel not found`, `Connection terminated`) | Parses `cloudflared --output json` logs in real time for immediate fatal signals instead of waiting for slow HTTP timeouts. |
| **`530` (1033) vs `502`/`503` origin confusion** | Distinguishes dead tunnels (`530` or `502`/`503` while `localhost:<port>` is open on IPv4/IPv6) from your local dev server simply being stopped. |
| **Polling spam & race conditions** | Uses local `http://127.0.0.1:<metricsPort>/ready` checks (zero `trycloudflare.com` traffic), rare `60s` public `HEAD` fallbacks, and `tunnelGeneration` guards so stale async probes never trigger double restarts. |

---

## Prerequisites

- **Node.js `>= 18.0.0`** or **Bun** (`npm`, `pnpm`, and `bun` supported)
- [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/installation) installed and available on `PATH` (or passed via `--bin` / `cloudflaredPath`)

Verify your environment at any time:

```bash
npx github:devsanthoshmk/cloudflaredjs check
# or once published to npm: npx cloudflaredjs check
```

---

## Installation & Quick Start

### Install as a dependency (GitHub — available now)

```bash
# npm
npm install github:devsanthoshmk/cloudflaredjs

# pnpm
pnpm add github:devsanthoshmk/cloudflaredjs

# bun
bun add github:devsanthoshmk/cloudflaredjs
```

> Once published to the npm registry, you can also install directly with `npm install cloudflaredjs` (or `pnpm add cloudflaredjs` / `bun add cloudflaredjs`).

### Run directly via CLI (no install required)

```bash
# npm
npx github:devsanthoshmk/cloudflaredjs start 3000
# or once published to npm: npx cloudflaredjs start 3000

# pnpm
pnpm dlx github:devsanthoshmk/cloudflaredjs start 3000
# or once published to npm: pnpm dlx cloudflaredjs start 3000

# bun
bunx github:devsanthoshmk/cloudflaredjs start 3000
# or once published to npm: bunx cloudflaredjs start 3000
```

Both `cloudflaredjs` and the short alias `cfjs` are installed as binaries.

### Zero-config stable URL (one-liner)

```bash
# Publishes to https://cfjs.sanpro.workers.dev and https://cfdjs.pages.dev/<dir>-3000
npx github:devsanthoshmk/cloudflaredjs start 3000 --stable
# Equivalent bare --publish (or `npx cloudflaredjs start 3000 --stable` once published to npm):
npx github:devsanthoshmk/cloudflaredjs start 3000 --publish
```

### Custom Worker & key

```bash
npx github:devsanthoshmk/cloudflaredjs start 3000 \
  --publish https://cfjs.<subdomain>.workers.dev \
  --key demo \
  --token "$CFJS_API_TOKEN"
# (or `npx cloudflaredjs start ...` once published to npm)
```

---

## Using with Vite Dev Server

### Option 1: Zero-config Vite plugin (recommended, single terminal)

Install `cloudflaredjs` (`npm install -D github:devsanthoshmk/cloudflaredjs`), then add `cloudflaredTunnel` from `cloudflaredjs/vite` to `vite.config.js` / `vite.config.ts`:

```js
import { defineConfig } from 'vite';
import { cloudflaredTunnel } from 'cloudflaredjs/vite';

export default defineConfig({
  plugins: [
    cloudflaredTunnel({
      stable: true, // publishes to https://cfjs.sanpro.workers.dev/<key> & https://cfdjs.pages.dev/<key>
      // key: 'my-vite-app', // optional: auto-derived from folder + port
    }),
  ],
});
```

Then just run `npm run dev` (`vite`):

- **Serve-only (`apply: 'serve'`):** Automatically skipped during `vite build`; `vite preview` is also skipped unless `preview: true` is enabled.
- **Auto-configures Vite:** Adds `.trycloudflare.com` (and the publish hostname) to `server.allowedHosts` (and `preview.allowedHosts` when `preview: true`) to avoid `403 Blocked request`, and sets `server.hmr.clientPort: 443` when unset so HMR WebSockets work over HTTPS.
- **Full lifecycle management:** Detects Vite's bound port (even if `5173` or `4173` increments), prints the `trycloudflare.com`, Worker proxy, and Pages URLs on startup, rotates and republishes on tunnel failure, and kills `cloudflared` cleanly when Vite exits.
- **Plugin options:** `enabled`, `preview` (`boolean`, default `false` — enables `configurePreviewServer` + `preview.allowedHosts` for `vite preview` while `apply: 'serve'` keeps `vite build` untouched), `stable`, `publish` (`true | 'default' | string`), `key`, `token` (defaults to `CFJS_API_TOKEN`), `pagesUrl`, `configureAllowedHosts`, `configureHmr`, `onUrl`, `onError`, `onEvent`, plus all [`startCloudflared` options](#startcloudflaredoptions) (`verbose`, `delay`, `afterFaultRetries`, `startupTimeoutMs`, `startupMaxLines`, `startupRetries`, `publicCheckIntervalMs`, `cloudflaredPath`, `protocol`).

### Option 2: Two-terminal CLI (or custom Node script)

If you prefer not to modify `vite.config.js` via plugin, allow tunnel hosts in `server.allowedHosts` (required in Vite 5.4+ / 6+) and set `server.hmr.clientPort: 443` if HMR connects to `:5173` instead of `:443`:

```js
import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    allowedHosts: ['.trycloudflare.com', 'cfjs.sanpro.workers.dev'], // or `true` for local dev
    hmr: {
      clientPort: 443,
    },
  },
});
```

Run Vite on its default port (`5173`) and expose it from a second terminal:

```bash
npx github:devsanthoshmk/cloudflaredjs start 5173 --stable --key my-vite-app
```

This prints both stable URLs:
- **Worker proxy:** `https://cfjs.sanpro.workers.dev/my-vite-app`
- **Pages iframe:** `https://cfdjs.pages.dev/my-vite-app`

Or launch both in one Node script using `createTunnel()`:

```js
import { spawn } from 'node:child_process';
import { createTunnel } from 'cloudflaredjs';

const vite = spawn('npx', ['vite', '--port', '5173'], { stdio: 'inherit' });
const tunnel = createTunnel();

const url = await tunnel.startCloudflared({
  port: 5173,
  autoFaultDetectionAndUpdate: true,
  successCallback: (newUrl) => console.log('Tunnel rotated:', newUrl),
  faultCallback: ({ message }) => {
    console.error('Tunnel failed:', message);
    vite.kill('SIGTERM');
    process.exit(1);
  },
});

console.log('Vite live at:', url);
process.on('SIGINT', () => {
  tunnel.killChild();
  vite.kill('SIGINT');
  process.exit(0);
});
```

### Proxy vs Pages Iframe for Vite

- **Worker Proxy (`https://cfjs.sanpro.workers.dev/my-vite-app`):** Handles Vite's root-relative `/@vite/client` and `/src/*` module requests automatically using the `__cfjs_key` cookie and `Referer` header, and forwards WebSocket upgrades (`101`) for HMR.
- **Pages Iframe (`https://cfdjs.pages.dev/my-vite-app`):** Points the `<iframe>` directly at the active `trycloudflare.com` URL for zero proxy overhead, while auto-reloading whenever the tunnel rotates.

---

## Build & Preview Workflows

### 1. Vite Build + Preview (single config with `preview: true`)

```js
// vite.config.js
import { defineConfig } from 'vite';
import { cloudflaredTunnel } from 'cloudflaredjs/vite';

export default defineConfig({
  plugins: [
    cloudflaredTunnel({
      stable: true,
      preview: true,
      key: 'my-preview',
    }),
  ],
});
```

```bash
npm run build && npm run preview
```

`vite build` stays untouched (`apply: 'serve'`), and `vite preview` automatically starts the tunnel on port `4173` and prints your stable proxy and Pages URLs.

### 2. Vite / Next.js / Astro Preview via CLI

```bash
# Terminal 1: build and start preview server
npm run build && npm run preview   # or: npm run build && npx next start -p 3000

# Terminal 2: expose preview port (4173 for Vite/Astro, 3000 for Next.js)
npx github:devsanthoshmk/cloudflaredjs start 4173 --stable --key my-preview
```

### 3. Any Static `dist/` or `out/` Build

```bash
# Serve the built directory locally
npx serve -s dist -l 4173
# or: python3 -m http.server 4173 -d dist

# Expose with a stable preview URL
npx github:devsanthoshmk/cloudflaredjs start 4173 --stable --key dist-preview
```

### 4. Programmatic Build-and-Share Script

```js
import { execSync, spawn } from 'node:child_process';
import { createTunnel } from 'cloudflaredjs';

execSync('npm run build', { stdio: 'inherit' });
const server = spawn('npx', ['serve', '-s', 'dist', '-l', '4173'], { stdio: 'inherit' });

const tunnel = createTunnel();
const key = 'dist-preview';

const share = async (url) => {
  await fetch(`https://cfjs.sanpro.workers.dev/_u/${key}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(process.env.CFJS_API_TOKEN
        ? { authorization: `Bearer ${process.env.CFJS_API_TOKEN}` }
        : {}),
    },
    body: JSON.stringify({ url }),
  });
  console.log('Proxy:', `https://cfjs.sanpro.workers.dev/${key}`); // tiny reverse proxy
  console.log('Pages:', `https://cfdjs.pages.dev/${key}`); // auto-reloading iframe for reviewers
};

const initialUrl = await tunnel.startCloudflared({
  port: 4173,
  autoFaultDetectionAndUpdate: true,
  successCallback: (newUrl) => void share(newUrl),
  faultCallback: ({ message }) => {
    console.error('Tunnel failed:', message);
    server.kill('SIGTERM');
    process.exit(1);
  },
});

await share(initialUrl);
```

---

## CLI Reference

```text
cloudflaredjs start <port> [options]
cloudflaredjs check [options]
cfjs <command> [options]
```

### Commands

- `start <port>` — Start a persistent `trycloudflare.com` Quick Tunnel with automatic fault detection and rotation enabled.
- `check` — Verify runtime (`node` / `bun`), `cloudflared` binary version, and `trycloudflare.com` DNS resolution.

### `start` Options

| Option | Default | Description |
| --- | --- | --- |
| `-p, --port <port>` | — | Local port to expose (`1`–`65535`). Alternative to positional `<port>`. |
| `--delay <ms>` | `8000` | Local `/ready` check interval and base restart backoff delay in ms. |
| `--retries <n>` | `10` | Max recovery retries (`afterFaultRetries`) before exiting with code `1`. |
| `--timeout <ms>` | `30000` | Startup timeout in ms waiting for a `trycloudflare.com` URL. |
| `--public-interval <ms>` | `60000` | Periodic public `HEAD` fallback probe interval in ms (`0` disables). |
| `--protocol <mode>` | `auto` | Transport protocol: `auto`, `quic`, or `http2`. |
| `--bin <path>` | `cloudflared` | Path to the `cloudflared` executable. |
| `--stable` | `false` | Publish to default stable Worker & Pages URLs (`https://cfjs.sanpro.workers.dev` / `https://cfdjs.pages.dev/<key>`). |
| `--publish [workerUrl]` | `https://cfjs.sanpro.workers.dev` | Publish via `PUT <workerUrl>/_u/<key>` on start/rotation. Accepts bare `--publish`, `--publish=default`, or a custom URL (env: `CFJS_PUBLISH_URL`). |
| `--key <key>` | `<dir>-<port>` | Optional key for `--stable`/`--publish`. Auto-derives `<cwd-basename>-<port>`; must match `^[a-zA-Z0-9_-]{1,64}$` (rejects `_u`, `_health`). |
| `--token <apiToken>` | `CFJS_API_TOKEN` | Bearer token for `--publish` (falls back to `CFJS_API_TOKEN` env var). |
| `--exec <command>` | — | Shell command to run on start and rotation (`CLOUDFLARED_URL` env var and `{url}` placeholder). |
| `--verbose` | `false` | Enable verbose console logging and `./cloudflaredjs.<port>.logs.txt`. |
| `--json` | `false` | Emit NDJSON events to `stdout` (`published` emits `{ url, key, endpoint, proxyUrl, pagesUrl, status }`; `--exec` output goes to `stderr`). |

> Env overrides: `CFJS_PUBLISH_URL` (default `https://cfjs.sanpro.workers.dev`) and `CFJS_PAGES_URL` (default `https://cfdjs.pages.dev`, or your custom domain).

### `check` & General Options

| Option | Description |
| --- | --- |
| `--bin <path>` | Path to `cloudflared` executable (`check` and `start`). |
| `--json` | Output `check` report or `start` lifecycle events as JSON. |
| `-h, --help` | Show CLI help. |
| `-v, --version` | Show CLI version. |

---

## Programmatic API Reference

`cloudflaredjs` ships full TypeScript declarations in [`index.d.ts`](index.d.ts).

```js
import { createTunnel } from 'cloudflaredjs';

const tunnel = createTunnel();

const url = await tunnel.startCloudflared({
  port: 3000,
  autoFaultDetectionAndUpdate: true,
  protocol: 'auto',
  onEvent: (event) => {
    console.log(event.type, event.status, event.url);
  },
  successCallback: (newUrl) => {
    console.log('Rotated to:', newUrl);
  },
  faultCallback: ({ message, retries }) => {
    console.error(`Failed after ${retries} retries: ${message}`);
  },
});

console.log('Initial URL:', url);
console.log('Status:', tunnel.getStatus());

// Stop cleanly:
tunnel.killChild();
```

### `createTunnel()`

Returns an isolated `TunnelInstance` (`{ startCloudflared, killChild, getStatus }`). Multiple instances can run independently without sharing global state.

### `startCloudflared(options)`

Returns `Promise<string>` resolving to the initial `https://*.trycloudflare.com` URL.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `port` | `number` | — | **Required.** Local port (`1`–`65535`) exposed as `http://localhost:<port>`. |
| `verbose` | `boolean` | `false` | Logs detailed lifecycle diagnostics and appends raw lines to `./cloudflaredjs.<port>.logs.txt`. |
| `autoFaultDetectionAndUpdate` | `boolean` | `false` | Enables log-driven fault detection, `/ready` monitoring, public fallback probes, and auto-rotation. |
| `successCallback` | `(url: string) => void` | `() => {}` | Invoked with the new URL after a runtime recovery rotation. |
| `faultCallback` | `(info: { message: string; retries: number }) => void` | — | **Required when `autoFaultDetectionAndUpdate` is `true`.** Invoked if retries exceed `afterFaultRetries`. |
| `onEvent` | `(event: TunnelEvent) => void` | — | Structured lifecycle event listener. |
| `delay` | `number` | `8000` | Base interval/backoff delay in ms (clamped to `>= 1000`ms for checks/recovery). |
| `afterFaultRetries` | `number` | `10` | Maximum recovery attempts before entering `'failed'` state and invoking `faultCallback`. |
| `startupTimeoutMs` | `number` | `30000` | Max ms to wait for initial `trycloudflare.com` URL. |
| `startupMaxLines` | `number` | `80` | Max stdout/stderr lines before aborting startup if no URL appears. |
| `startupRetries` | `number` | `0` / `<= 3` | Retries on transient/`429` startup failures (defaults to `min(3, afterFaultRetries)` when `autoFaultDetectionAndUpdate` is `true`, else `0`). |
| `publicCheckIntervalMs` | `number` | `60000` | Interval in ms for public `HEAD` fallback probes (`0` disables periodic public probes). |
| `cloudflaredPath` | `string` | `'cloudflared'` | Custom path or executable name for `cloudflared`. |
| `protocol` | `'auto' \| 'quic' \| 'http2'` | `'auto'` | Transport protocol passed to `cloudflared` (omitted when `'auto'`). |

### `getStatus()`

Returns a JSON-serializable `TunnelStatus` snapshot:

```ts
{
  status: 'idle' | 'starting' | 'running' | 'reconnecting' | 'waiting-network' | 'failed' | 'stopped';
  port: number | null;
  url: string | null;
  previousUrl: string | null;
  protocol: string | null;
  lastError: string | null;
  restartCount: number;
  updatedAt: string | null;
}
```

### `killChild()`

Idempotently terminates the `cloudflared` child process group, clears timers/sleeps, unregisters signal handlers, and emits `'stopped'` once.

### `TunnelEvent` Types (`onEvent`)

Every event includes `{ type, time, port, url, previousUrl, status }` plus optional context:

- `started` — Initial tunnel URL is live.
- `url_updated` — Tunnel rotated to a new URL after a fault (`restartCount` incremented).
- `error` — Startup attempt or runtime failure occurred (`error`, optional `startupAttempt`).
- `fault` — Recovery exhausted `afterFaultRetries` (`error`, `retries`).
- `network_down` — DNS lookup for `trycloudflare.com` failed while waiting to reconnect (`error`).
- `network_restored` — Connectivity to `trycloudflare.com` DNS recovered.
- `stopped` — Tunnel stopped via `killChild()`.

---

## Cloudflare Worker (Tiny Proxy + D1) & Pages (Seamless Iframe)

For a permanent URL without running your own database, deploy the ready-to-use edge stack in [`cloudflare/`](cloudflare/).

### 1. Worker Tiny Reverse Proxy (`cloudflare/worker/src/index.js`)

Stores `<key> -> https://<random>.trycloudflare.com` in Cloudflare D1 with a 3-second per-isolate memory cache (immediately refreshed on `PUT`/`POST` and invalidated on `DELETE`).

- **Shortest proxy URL:** `https://<worker>/<key>` (or `https://<worker>/<key>/subpath`)
- **Zero-prefix custom domain:** `https://<key>.<your-domain>` (set `BASE_DOMAIN` in `cloudflare/worker/wrangler.jsonc`, or use any `>= 3`-label custom domain; `.workers.dev` and `.pages.dev` are automatically excluded)
- **Asset & SPA routing:** Issuing HTML under `/<key>` sets an `HttpOnly` `__cfjs_key` cookie (stripped before forwarding upstream) and checks `Referer` so root-relative assets like `/_next/...` or `/assets/...` resolve seamlessly.
- **WebSocket / HMR & redirects:** Passes through `101` WebSocket upgrades (Vite/Next.js HMR) and rewrites `Location` headers with `redirect: "manual"`.
- **Write protection (`API_TOKEN`):** When `API_TOKEN` secret is set, `PUT /_u/:key`, `POST /_u`, `DELETE /_u/:key`, and legacy `GET /?key=<key>&url=<url>` require `Authorization: Bearer <token>` or `?token=<token>`. `GET /_u/:key` and proxy traffic stay public.

### 2. Pages Seamless `<iframe>` Viewer (`cloudflare/pages/index.html`)

Deployed under Pages project **`cfdjs`** (serving at `https://cfdjs.pages.dev`, overridable via `CFJS_PAGES_URL` or a custom domain), a single static HTML file serves both the root landing page and the fullscreen tunnel viewer:

- **Root landing page (`https://cfdjs.pages.dev/`):** Visiting with no key displays an SEO landing page and quick-open key bar, backed by `cloudflare/pages/robots.txt`, `cloudflare/pages/sitemap.xml`, and `SoftwareApplication` JSON-LD.
- **Fullscreen tunnel viewer:** When a key is present, polls `GET <workerUrl>/_u/<key>` every 10 seconds, loads your tunnel fullscreen, and reloads cleanly if the URL rotates. When neither `?api=` nor `/config.json` is present, it automatically falls back to `https://cfjs.sanpro.workers.dev`.
- **Supported URL formats:**
  - Path: `https://cfdjs.pages.dev/<key>`
  - Query: `https://cfdjs.pages.dev/?k=<key>` or `?key=<key>`
  - Hash: `https://cfdjs.pages.dev/#<key>`
- **Query options:**
  - `?mode=proxy` — Points the `<iframe>` at `<workerUrl>/<key>` instead of the raw `trycloudflare.com` domain (forces a fresh iframe reload via `about:blank` on rotation).
  - `?api=<workerUrl>` — Overrides `/config.json` and the default Worker URL dynamically.
- **Google Search Console verification:** Either uncomment and replace `<meta name="google-site-verification" content="YOUR_GSC_VERIFICATION_TOKEN" />` in `cloudflare/pages/index.html` (or place the `google*.html` verification file inside `cloudflare/pages/`), redeploy (`WRANGLER_ACC=connectwithsanthoshmk@gmail.com node cloudflare/scripts/deploy.mjs --skip-worker` or `node cloudflare/scripts/deploy.mjs`), and submit `https://cfdjs.pages.dev/sitemap.xml`.

### 3. Deploy to Cloudflare

Run the idempotent deployment helper (`cloudflare/scripts/deploy.mjs`):

```bash
# Preview commands without modifying anything
node cloudflare/scripts/deploy.mjs --dry-run

# Deploy using your existing wrangler login session
node cloudflare/scripts/deploy.mjs

# Or target a specific Cloudflare account via scoped API token
CLOUDFLARE_API_TOKEN="<token>" node cloudflare/scripts/deploy.mjs
```

`deploy.mjs` handles the full setup automatically:

- **Account guard:** Verifies the active account matches `connectwithsanthoshmk` in OAuth mode (configurable via `CF_EXPECTED_ACCOUNT`, or bypassable with `--allow-any-account`), and unconditionally blocks unintended/disallowed accounts even when `CLOUDFLARE_API_TOKEN` or `--allow-any-account` is set.
- **D1 provisioning:** Auto-detects or creates the `cloudflaredjs-tunnels` D1 database, writes its `database_id` into `cloudflare/worker/wrangler.jsonc`, and applies `cloudflare/schema.sql`.
- **Worker & Pages config:** Deploys the Worker, auto-populates `cloudflare/pages/config.json` from the deployed `https://*.workers.dev` URL when missing (for clean `/<key>` URLs without `?api=`), auto-creates the `cfdjs` Pages project (`cloudflare/pages/wrangler.jsonc`) if needed, and deploys Pages.

Flags & env vars: `--dry-run`, `--local` (apply `schema.sql` to local D1), `--skip-worker`, `--skip-pages`, `--allow-any-account`, `CF_EXPECTED_ACCOUNT`, and `CF_PAGES_PROJECT=<name>`. (To override `workerUrl` manually, copy `cloudflare/pages/config.example.json` to `cloudflare/pages/config.json`.)

To enable write protection on the Worker:

```bash
cd cloudflare/worker && npx wrangler secret put API_TOKEN
```

---

## Troubleshooting & Issue Handling

| Symptom / Error | Automatic Behavior | What You Should Do |
| --- | --- | --- |
| **`429 Too Many Requests` / `1015` / `Tunnelstore request failed`** | Retries startup (`startupRetries`, up to `30s` backoff) and backs off exponentially during runtime recovery (up to `60s`). | Wait 10–15 minutes if your IP was temporarily throttled; avoid running more than 3–4 concurrent Quick Tunnels. |
| **QUIC blocked (`Failed to dial`, handshake timeout)** | Tolerates up to 4 transient errors for 15s and resets the timer when `Switching to fallback protocol` or `Registered tunnel connection` logs appear. | Pass `--protocol http2` (or `protocol: 'http2'`) to skip QUIC probing on restrictive networks. |
| **HTTP `530` (Error `1033`)** | Triggers immediate tunnel rotation (`triggerRecovery`). | Handled automatically; verify `cloudflaredjs check` if rotations continue failing. |
| **HTTP `502` / `503` on public probe** | Checks `127.0.0.1:<port>` and `::1:<port>`. Rotates only if your local port *is* open; ignores if your app is down. | Start or restart your local server on `<port>` if it is not listening yet. |
| **`Unauthorized: Tunnel not found` / `Connection terminated`** | Immediately rotates the tunnel and invokes `successCallback` / `--publish` / `--exec`. | Normal for expired/invalidated tunnels; handled automatically. |
| **Machine loses internet / DNS drops** | Pauses in `'waiting-network'` state polling `trycloudflare.com` DNS without consuming `afterFaultRetries`. | Reconnect to the network; tunnel automatically resumes and emits `network_restored`. |
| **Iframe blocked (`X-Frame-Options` / `CSP frame-ancestors`)** | Direct `trycloudflare.com` and `?mode=proxy` preserve upstream security headers. | Ensure your local app allows framing (or remove restrictive `X-Frame-Options: DENY` in dev) if embedding via Pages `<iframe>`. |

---

## License

Licensed under the [MIT License](License).

## Disclaimer

`cloudflaredjs` is intended for **development, testing, and preview workflows**, not permanent production hosting. Quick Tunnels (`trycloudflare.com`) operate under Cloudflare’s Terms of Service—avoid running more than 3–4 simultaneous tunnels or restarting rapidly in tight loops, as Cloudflare may temporarily rate-limit your IP.
