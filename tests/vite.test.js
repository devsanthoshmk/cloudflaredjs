import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cloudflaredTunnelDefault, { cloudflaredTunnel } from '../vite.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflaredjs-vite-test-'));
}

function createMockBin(dir, name, jsSource) {
  const mjsPath = path.join(dir, `${name}.mjs`);
  const shPath = path.join(dir, name);
  fs.writeFileSync(mjsPath, jsSource, 'utf8');
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec "${process.execPath}" "${mjsPath}" "$@"\n`,
    'utf8'
  );
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

test('cloudflaredTunnel exposes default export, apply: serve, enabled: false no-op, and validates options', () => {
  assert.equal(cloudflaredTunnelDefault, cloudflaredTunnel);

  const disabled = cloudflaredTunnel({ enabled: false });
  assert.deepEqual(disabled, { name: 'cloudflaredjs', apply: 'serve' });
  assert.equal(disabled.config, undefined);
  assert.equal(disabled.configureServer, undefined);

  const active = cloudflaredTunnel();
  assert.equal(active.name, 'cloudflaredjs');
  assert.equal(active.apply, 'serve');
  assert.equal(typeof active.config, 'function');
  assert.equal(typeof active.configureServer, 'function');

  assert.throws(() => cloudflaredTunnel({ publish: '' }), /must be a non-empty/);
  assert.throws(() => cloudflaredTunnel({ publish: 'ftp://bad.example' }), /protocol/);
  assert.throws(() => cloudflaredTunnel({ key: '_u' }), /Invalid key/);
  assert.throws(() => cloudflaredTunnel({ key: 'bad key' }), /Invalid key/);
});

test('config() cleanly merges server.allowedHosts and server.hmr without mutating userConfig', () => {
  // 1. Default (no publishing): .trycloudflare.com + hmr.clientPort = 443
  const basePlugin = cloudflaredTunnel();
  assert.deepEqual(basePlugin.config({}), {
    server: {
      allowedHosts: ['.trycloudflare.com'],
      hmr: { clientPort: 443 },
    },
  });

  // 2. Custom publish host & existing array allowedHosts (non-mutating, deduplicated)
  const pubPlugin = cloudflaredTunnel({
    publish: 'https://my-worker.example.workers.dev',
  });
  const userCfg = {
    server: {
      allowedHosts: ['localhost', '.trycloudflare.com'],
      hmr: { protocol: 'wss' },
    },
  };
  const userCfgSnapshot = JSON.stringify(userCfg);
  const patch = pubPlugin.config(userCfg);
  assert.equal(JSON.stringify(userCfg), userCfgSnapshot);
  assert.deepEqual(patch, {
    server: {
      allowedHosts: ['localhost', '.trycloudflare.com', 'my-worker.example.workers.dev'],
      hmr: { protocol: 'wss', clientPort: 443 },
    },
  });

  // 3. allowedHosts: true is preserved (not overwritten) and hmr: false is respected
  assert.deepEqual(
    pubPlugin.config({
      server: { allowedHosts: true, hmr: false },
    }),
    {}
  );

  // 4. Existing hmr.clientPort is not overridden
  assert.deepEqual(
    basePlugin.config({
      server: { hmr: { clientPort: 8443 } },
    }),
    {
      server: {
        allowedHosts: ['.trycloudflare.com'],
      },
    }
  );

  // 5. configureAllowedHosts: false and configureHmr: false disable respective mutations
  const manualPlugin = cloudflaredTunnel({
    configureAllowedHosts: false,
    configureHmr: false,
  });
  assert.deepEqual(manualPlugin.config({}), {});
});

test('configureServer starts on listening, publishes with auto-derived key, rotates URL, and kills cloudflared on close', async (t) => {
  const tmpDir = createTempDir();
  const projectRoot = path.join(tmpDir, 'Vite Demo App');
  fs.mkdirSync(projectRoot);
  const stateFile = path.join(tmpDir, 'count.txt');
  const pidFile = path.join(tmpDir, 'child.pid');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const publishedCalls = [];
  let resolveTwoPublished;
  const twoPublishedPromise = new Promise((r) => {
    resolveTwoPublished = r;
  });

  const workerServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      publishedCalls.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(body),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      if (publishedCalls.length >= 2) {
        resolveTwoPublished();
      }
    });
  });

  await new Promise((resolve) => workerServer.listen(0, '127.0.0.1', resolve));
  t.after(() => workerServer.close());
  const { port: workerPort } = workerServer.address();
  const publishBase = `http://127.0.0.1:${workerPort}`;

  const mockBin = createMockBin(
    tmpDir,
    'cf-vite-rotate',
    `
    import fs from 'node:fs';
    const stateFile = ${JSON.stringify(stateFile)};
    const pidFile = ${JSON.stringify(pidFile)};
    const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
    fs.writeFileSync(stateFile, String(count));
    fs.writeFileSync(pidFile, String(process.pid));

    if (count === 1) {
      console.log(JSON.stringify({ level: 'info', message: 'https://vite-one.trycloudflare.com' }));
      setTimeout(() => {
        console.log(JSON.stringify({ level: 'error', message: 'Register tunnel error', error: 'Unauthorized: Tunnel not found' }));
      }, 250);
      setInterval(() => {}, 1000);
    } else {
      console.log(JSON.stringify({ level: 'info', message: 'https://vite-two.trycloudflare.com' }));
      setInterval(() => {}, 1000);
    }
    `
  );

  const viteHttpServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });

  const logs = [];
  const urlEvents = [];
  const errors = [];

  const plugin = cloudflaredTunnel({
    publish: publishBase,
    token: 'vite-secret',
    pagesUrl: 'https://cfdjs.pages.dev',
    cloudflaredPath: mockBin,
    delay: 1000,
    afterFaultRetries: 2,
    publicCheckIntervalMs: 0,
    onUrl: (info) => urlEvents.push(info),
    onError: (err) => errors.push(err),
  });

  const fakeServer = {
    httpServer: viteHttpServer,
    config: {
      root: projectRoot,
      logger: {
        info(msg) {
          logs.push(msg);
        },
        error(msg) {
          logs.push(`ERR:${msg}`);
        },
      },
    },
    async close() {
      await new Promise((resolve) => viteHttpServer.close(resolve));
    },
  };

  plugin.configureServer(fakeServer);

  await new Promise((resolve) => viteHttpServer.listen(0, '127.0.0.1', resolve));
  const { port: vitePort } = viteHttpServer.address();
  const expectedKey = `Vite-Demo-App-${vitePort}`;

  await twoPublishedPromise;
  await new Promise((r) => setTimeout(r, 50));

  assert.deepEqual(errors, []);
  assert.deepEqual(publishedCalls, [
    {
      method: 'PUT',
      url: `/_u/${expectedKey}`,
      auth: 'Bearer vite-secret',
      body: { url: 'https://vite-one.trycloudflare.com' },
    },
    {
      method: 'PUT',
      url: `/_u/${expectedKey}`,
      auth: 'Bearer vite-secret',
      body: { url: 'https://vite-two.trycloudflare.com' },
    },
  ]);

  assert.deepEqual(urlEvents, [
    {
      url: 'https://vite-one.trycloudflare.com',
      key: expectedKey,
      proxyUrl: `${publishBase}/${expectedKey}`,
      pagesUrl: `https://cfdjs.pages.dev/${expectedKey}`,
    },
    {
      url: 'https://vite-two.trycloudflare.com',
      key: expectedKey,
      proxyUrl: `${publishBase}/${expectedKey}`,
      pagesUrl: `https://cfdjs.pages.dev/${expectedKey}`,
    },
  ]);

  assert.ok(logs.some((l) => l.includes(`Proxy URL: ${publishBase}/${expectedKey}`)));
  assert.ok(logs.some((l) => l.includes(`Pages URL: https://cfdjs.pages.dev/${expectedKey}`)));

  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  await fakeServer.close();

  // Wait briefly for child process termination
  let alive = true;
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(childPid, 0);
      await new Promise((r) => setTimeout(r, 25));
    } catch {
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, `Expected mock cloudflared pid ${childPid} to exit on server.close()`);
});

test('configureServer works when httpServer is already listening and publish is disabled', async (t) => {
  const tmpDir = createTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-vite-quick',
    `
    console.log(JSON.stringify({ level: 'info', message: 'https://quick-only.trycloudflare.com' }));
    setInterval(() => {}, 1000);
    `
  );

  const viteHttpServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((resolve) => viteHttpServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (viteHttpServer.listening) {
      await new Promise((resolve) => viteHttpServer.close(resolve));
    }
  });

  let resolveUrl;
  const urlPromise = new Promise((r) => {
    resolveUrl = r;
  });

  const plugin = cloudflaredTunnel({
    cloudflaredPath: mockBin,
    delay: 1000,
    publicCheckIntervalMs: 0,
    onUrl: (info) => resolveUrl(info),
  });

  const fakeServer = {
    httpServer: viteHttpServer,
    config: { root: tmpDir },
  };
  plugin.configureServer(fakeServer);

  const info = await urlPromise;
  assert.deepEqual(info, { url: 'https://quick-only.trycloudflare.com' });

  await new Promise((resolve) => viteHttpServer.close(resolve));
});

test('configureServer handles null httpServer (middlewareMode) and cancels cleanly if closed before startup finishes', async (t) => {
  const tmpDir = createTempDir();
  const pidFile = path.join(tmpDir, 'pending-child.pid');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. middlewareMode (httpServer === null) does not throw
  const middlewarePlugin = cloudflaredTunnel({ pagesUrl: 'default' });
  assert.doesNotThrow(() => {
    middlewarePlugin.configureServer({ httpServer: null, config: {} });
  });

  // 2. server.close() while cloudflared is still starting kills the child without errors or onUrl
  const mockBin = createMockBin(
    tmpDir,
    'cf-vite-slow-start',
    `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
    `
  );

  const viteHttpServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((resolve) => viteHttpServer.listen(0, '127.0.0.1', resolve));

  const logs = [];
  const urlEvents = [];
  const errors = [];
  const tunnelEvents = [];

  const plugin = cloudflaredTunnel({
    cloudflaredPath: mockBin,
    delay: 1000,
    startupTimeoutMs: 10000,
    publicCheckIntervalMs: 0,
    onUrl: (info) => urlEvents.push(info),
    onError: (err) => errors.push(err),
    onEvent: (evt) => tunnelEvents.push(evt),
  });

  const fakeServer = {
    httpServer: viteHttpServer,
    config: {
      root: tmpDir,
      logger: {
        info(msg) {
          logs.push(msg);
        },
        error(msg) {
          logs.push(`ERR:${msg}`);
        },
      },
    },
    async close() {
      await new Promise((resolve) => viteHttpServer.close(resolve));
    },
  };

  plugin.configureServer(fakeServer);

  for (let i = 0; i < 40 && !fs.existsSync(pidFile); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(fs.existsSync(pidFile), 'Expected mock cloudflared to spawn before close');
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));

  await fakeServer.close();
  await new Promise((r) => setTimeout(r, 80));

  let alive = true;
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(childPid, 0);
      await new Promise((r) => setTimeout(r, 25));
    } catch {
      alive = false;
      break;
    }
  }

  assert.equal(alive, false, `Expected pending startup pid ${childPid} to exit on server.close()`);
  assert.deepEqual(errors, []);
  assert.deepEqual(urlEvents, []);
  assert.equal(logs.some((l) => l.startsWith('ERR:')), false);
  assert.equal(tunnelEvents.some((e) => e.type === 'error' || e.type === 'fault'), false);
});

test('preview: false (default) leaves preview.allowedHosts untouched and configurePreviewServer is a no-op', async (t) => {
  const tmpDir = createTempDir();
  const spawnMarker = path.join(tmpDir, 'should-not-spawn');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-preview-noop',
    `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(spawnMarker)}, 'spawned');
    console.log(JSON.stringify({ level: 'info', message: 'https://never.trycloudflare.com' }));
    setInterval(() => {}, 1000);
    `
  );

  const plugin = cloudflaredTunnel({ cloudflaredPath: mockBin });
  const cfgPatch = plugin.config({ preview: { allowedHosts: ['example.com'] } });
  assert.equal(cfgPatch.preview, undefined);

  const previewHttpServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((resolve) => previewHttpServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (previewHttpServer.listening) {
      await new Promise((resolve) => previewHttpServer.close(resolve));
    }
  });

  let called = false;
  const pluginWithCb = cloudflaredTunnel({
    cloudflaredPath: mockBin,
    onUrl: () => {
      called = true;
    },
  });

  pluginWithCb.configurePreviewServer({
    httpServer: previewHttpServer,
    config: { root: tmpDir },
  });

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(called, false);
  assert.equal(fs.existsSync(spawnMarker), false);
});

test('preview: true configures preview.allowedHosts, starts and publishes on configurePreviewServer, and cleans up on close', async (t) => {
  const tmpDir = createTempDir();
  const projectRoot = path.join(tmpDir, 'Preview App');
  fs.mkdirSync(projectRoot);
  const pidFile = path.join(tmpDir, 'preview-child.pid');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. config() merges preview.allowedHosts (and respects preview.allowedHosts === true)
  const stablePreviewPlugin = cloudflaredTunnel({ preview: true, stable: true });
  const userCfg = { preview: { allowedHosts: ['localhost', '.trycloudflare.com'] } };
  const snapshot = JSON.stringify(userCfg);
  const patch = stablePreviewPlugin.config(userCfg);
  assert.equal(JSON.stringify(userCfg), snapshot);
  assert.deepEqual(patch.preview, {
    allowedHosts: ['localhost', '.trycloudflare.com', 'cfjs.sanpro.workers.dev'],
  });
  assert.equal(
    stablePreviewPlugin.config({ preview: { allowedHosts: true } }).preview,
    undefined
  );

  // 2. configurePreviewServer attaches tunnel, publishes, and kills child on close()
  const publishedCalls = [];
  let resolvePublished;
  const publishedPromise = new Promise((r) => {
    resolvePublished = r;
  });

  const workerServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      publishedCalls.push({
        method: req.method,
        url: req.url,
        body: JSON.parse(body),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      resolvePublished();
    });
  });

  await new Promise((resolve) => workerServer.listen(0, '127.0.0.1', resolve));
  t.after(() => workerServer.close());
  const { port: workerPort } = workerServer.address();
  const publishBase = `http://127.0.0.1:${workerPort}`;

  const mockBin = createMockBin(
    tmpDir,
    'cf-vite-preview',
    `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    console.log(JSON.stringify({ level: 'info', message: 'https://preview-live.trycloudflare.com' }));
    setInterval(() => {}, 1000);
    `
  );

  const previewHttpServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });

  const urlEvents = [];
  const errors = [];

  const plugin = cloudflaredTunnel({
    preview: true,
    stable: true,
    publish: publishBase,
    cloudflaredPath: mockBin,
    delay: 1000,
    publicCheckIntervalMs: 0,
    onUrl: (info) => urlEvents.push(info),
    onError: (err) => errors.push(err),
  });

  const fakePreviewServer = {
    httpServer: previewHttpServer,
    config: { root: projectRoot },
    async close() {
      await new Promise((resolve) => previewHttpServer.close(resolve));
    },
  };

  plugin.configurePreviewServer(fakePreviewServer);

  await new Promise((resolve) => previewHttpServer.listen(0, '127.0.0.1', resolve));
  const { port: previewPort } = previewHttpServer.address();
  const expectedKey = `Preview-App-${previewPort}`;

  await publishedPromise;
  await new Promise((r) => setTimeout(r, 40));

  assert.deepEqual(errors, []);
  assert.deepEqual(publishedCalls, [
    {
      method: 'PUT',
      url: `/_u/${expectedKey}`,
      body: { url: 'https://preview-live.trycloudflare.com' },
    },
  ]);
  assert.deepEqual(urlEvents, [
    {
      url: 'https://preview-live.trycloudflare.com',
      key: expectedKey,
      proxyUrl: `${publishBase}/${expectedKey}`,
      pagesUrl: `https://cfdjs.pages.dev/${expectedKey}`,
    },
  ]);

  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  await fakePreviewServer.close();

  let alive = true;
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(childPid, 0);
      await new Promise((r) => setTimeout(r, 25));
    } catch {
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, `Expected preview cloudflared pid ${childPid} to exit on close()`);
});
