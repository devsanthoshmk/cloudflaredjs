# cloudflaredjs

`cloudflaredjs` is an open-source ngrok alternative built on Cloudflare Quick Tunnel (`trycloudflare.com`). It provides a self-healing tunnel CLI, JavaScript SDK, and Vite plugin to expose localhost over HTTPS for live demos, webhooks, mobile testing, and build previews.

Quick Tunnel URLs change whenever a connection drops or restarts. `cloudflaredjs` watches `cloudflared` JSON logs and its local `/ready` endpoint, restarts unhealthy tunnels automatically, and can republish each rotated URL behind one stable link.

## 1. CLI: expose localhost from any stack

Make sure you have Node.js 18+ or Bun, and install [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) on your `PATH`, or pass `--bin <path>` if it lives elsewhere. Then check your setup and open a tunnel:

```sh
npx github:devsanthoshmk/cloudflaredjs check
npx github:devsanthoshmk/cloudflaredjs start 8080 --stable --key my-app
```

`check` verifies your runtime, `cloudflared` binary, and `trycloudflare.com` DNS resolution. Keep your server running in one terminal and run `start` in another. Because the tunnel only forwards to a local port, it works with any language or static server without changing application code:

| Local server | Typical port |
| --- | --- |
| Java / Spring Boot | `8080` |
| Rust | `8000` |
| Python | `8000` |
| Go | `8080` |
| C / C++ | `9000` |
| Node.js / Next.js | `3000` |
| Static `dist/` preview | `4173` |

Pass whichever port your server listens on. To share a production build preview, run `npm run build`, start `npx vite preview --port 4173` or `npx serve dist -l 4173`, and point `start` at `4173`.

### Install for repeated use

Installing the package gives you both the `cloudflaredjs` CLI and its `cfjs` alias, along with the JavaScript SDK and Vite plugin:

```sh
npm install github:devsanthoshmk/cloudflaredjs
pnpm add github:devsanthoshmk/cloudflaredjs
bun add github:devsanthoshmk/cloudflaredjs
```

Run the installed CLI with your package manager, replacing `start` with `check` whenever you want to re-verify your environment:

```sh
npm exec -- cloudflaredjs start 8080 --stable --key my-app
pnpm exec cloudflaredjs start 8080 --stable --key my-app
bun run cloudflaredjs start 8080 --stable --key my-app
```

Inside `package.json` scripts, you can call `cloudflaredjs` or `cfjs` directly:

```json
{
  "scripts": {
    "share:preview": "cfjs start 4173 --stable --key my-preview"
  }
}
```

## 2. Vite plugin: auto-tunnel for dev and preview

After installing `cloudflaredjs`, register `cloudflaredTunnel` in `vite.config.js`:

```js
import { defineConfig } from 'vite';
import { cloudflaredTunnel } from 'cloudflaredjs/vite';

export default defineConfig({
  plugins: [cloudflaredTunnel({ stable: true, preview: true })],
});
```

When you run `vite dev`, the plugin launches a Cloudflare Quick Tunnel alongside your dev server, adds `.trycloudflare.com` and the publish Worker host to `allowedHosts`, and defaults `server.hmr.clientPort` to `443` so WebSocket HMR works over HTTPS through the Worker link. Setting `preview: true` extends the same tunnel setup to `vite preview`, while `vite build` skips the plugin.

## Stable links, privacy, and self-hosting

With `--stable` in the CLI or `stable: true` in the Vite plugin, `cloudflaredjs` publishes your initial `trycloudflare.com` URL and every rotation under the same key. If you omit `--key`, it derives `<directory>-<port>` from your working directory.

- `https://cfjs.sanpro.workers.dev/<key>` reverse-proxies HTTP requests and WebSocket upgrades, including Vite HMR, to your active tunnel.
- `https://cfdjs.pages.dev/<key>` opens your app in a fullscreen iframe and reloads automatically when the tunnel URL rotates.

When publishing is enabled, the registry stores only `{ key, url, updated_at }` in Cloudflare D1. The app does not store request payloads, headers, cookies, credentials, or traffic logs in the registry. Cloudflare Worker platform logging is separate, and the checked-in `cloudflare/worker/wrangler.jsonc` enables Worker observability.

To run locally with no registry writes, leave off `--stable`, `--publish`, and `--key`:

```sh
npx github:devsanthoshmk/cloudflaredjs start 8080
```

`cloudflaredjs` still monitors and restarts the tunnel on failures, printing each new `trycloudflare.com` URL to your terminal.

To host stable links on your own Cloudflare account, configure the [`cloudflare/`](cloudflare/) stack with your D1 database and account settings, deploy with `node cloudflare/scripts/deploy.mjs`, and point the CLI at your Worker:

```sh
npx github:devsanthoshmk/cloudflaredjs start 8080 \
  --publish https://your-worker.workers.dev --key my-app
```

To restrict writes to your Worker, set the `API_TOKEN` secret on Cloudflare and pass the same value via `CFJS_API_TOKEN` or `--token`.

## JavaScript SDK

Use `createTunnel()` to embed a self-healing tunnel inside a Node.js or Bun script:

```js
import { createTunnel } from 'cloudflaredjs';

const tunnel = createTunnel();
const url = await tunnel.startCloudflared({
  port: 3000,
  autoFaultDetectionAndUpdate: true,
  successCallback: (newUrl) => console.log('New URL:', newUrl),
  faultCallback: ({ message }) => console.error(message),
});

console.log(url, tunnel.getStatus());
process.once('SIGINT', () => tunnel.killChild());
```

Run `npx github:devsanthoshmk/cloudflaredjs --help` for all CLI flags, or read [`document.md`](document.md) for the Worker, D1, Pages, and recovery reference.

## Troubleshooting

- **`cloudflared` missing or DNS failing:** Run `check` to narrow down the cause, then install `cloudflared`, pass `--bin <path>`, or verify outbound DNS access to `trycloudflare.com`.
- **QUIC handshake times out:** Pass `--protocol http2` to use HTTP/2 instead of QUIC.
- **Cloudflare returns `429` or `1015`:** Let the exponential backoff retry, and reduce the number of concurrent tunnels.
- **Public URL returns `502` or `503`:** Confirm your local server is running and accepting connections on `http://localhost:<port>`.
- **Pages link shows a blank iframe:** Check whether your app sends restrictive `X-Frame-Options` or `Content-Security-Policy` headers, or open the Worker link directly.

## License and terms

[MIT](License). Cloudflare Quick Tunnels are intended for development, testing, and previews, and use is subject to [Cloudflare's terms](https://www.cloudflare.com/terms/).
