import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTunnel } from '../main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.js');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflaredjs-test-'));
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

function runCli(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test('createTunnel validates inputs, reports status, and killChild is idempotent', async () => {
  const events = [];
  const tunnel = createTunnel();

  assert.deepEqual(tunnel.getStatus(), {
    status: 'idle',
    port: null,
    url: null,
    previousUrl: null,
    protocol: null,
    lastError: null,
    restartCount: 0,
    updatedAt: null,
  });

  await assert.rejects(
    () => tunnel.startCloudflared({ port: 0 }),
    /Invalid port/
  );
  await assert.rejects(
    () => tunnel.startCloudflared({ port: 70000 }),
    /Invalid port/
  );
  await assert.rejects(
    () => tunnel.startCloudflared({ port: 3000, autoFaultDetectionAndUpdate: true }),
    /autoFaultDetectionAndUpdate=true/
  );

  const tunnelWithEvents = createTunnel();
  await assert.rejects(
    () => tunnelWithEvents.startCloudflared({
      port: 3000,
      cloudflaredPath: '/nonexistent/cloudflared-missing-bin',
      onEvent: (evt) => events.push(evt),
    }),
    /ENOENT|spawn/i
  );

  assert.equal(tunnelWithEvents.getStatus().status, 'failed');
  tunnelWithEvents.killChild();
  assert.equal(tunnelWithEvents.getStatus().status, 'stopped');
  tunnelWithEvents.killChild();
  assert.equal(tunnelWithEvents.getStatus().status, 'stopped');

  const stoppedEvents = events.filter((e) => e.type === 'stopped');
  assert.equal(stoppedEvents.length, 1);
});

test('startup fails immediately on precheck hard_fail=true', async (t) => {
  const tmpDir = createTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-hardfail',
    `
    console.log(JSON.stringify({ level: 'info', message: 'precheck', hard_fail: true }));
    setInterval(() => {}, 1000);
    `
  );

  const tunnel = createTunnel();
  t.after(() => tunnel.killChild());

  await assert.rejects(
    () => tunnel.startCloudflared({
      port: 3000,
      cloudflaredPath: mockBin,
      startupTimeoutMs: 5000,
    }),
    /hard_fail=true/
  );

  assert.equal(tunnel.getStatus().status, 'failed');
});

test('startup fails on plain-text 429 exit when startupRetries=0', async (t) => {
  const tmpDir = createTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-429',
    `
    console.error('failed to request quick Tunnel: 429 Too Many Requests');
    process.exit(1);
    `
  );

  const tunnel = createTunnel();
  t.after(() => tunnel.killChild());

  await assert.rejects(
    () => tunnel.startCloudflared({
      port: 3000,
      cloudflaredPath: mockBin,
      startupRetries: 0,
    }),
    /429 Too Many Requests/
  );

  assert.equal(tunnel.getStatus().status, 'failed');
});

test('handles QUIC->http2 fallback, ignores benign origin/ICMP logs, and rotates on fatal error', async (t) => {
  const tmpDir = createTempDir();
  const stateFile = path.join(tmpDir, 'count.txt');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-rotate',
    `
    import fs from 'node:fs';
    const stateFile = ${JSON.stringify(stateFile)};
    const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
    fs.writeFileSync(stateFile, String(count));

    if (count === 1) {
      console.log(JSON.stringify({ level: 'info', message: 'https://first-tunnel.trycloudflare.com', protocol: 'quic' }));
      setTimeout(() => {
        console.log(JSON.stringify({ level: 'error', message: 'Failed to dial', error: 'timeout: handshake did not complete in time' }));
      }, 60);
      setTimeout(() => {
        console.log(JSON.stringify({ level: 'info', message: 'Switching to fallback protocol', suggested_protocol: 'http2' }));
        console.log(JSON.stringify({ level: 'info', message: 'Registered tunnel connection', connIndex: 0, protocol: 'http2' }));
      }, 120);
      setTimeout(() => {
        console.log(JSON.stringify({ level: 'error', message: 'Incoming request ended abruptly', originService: 'http://localhost:3000', type: 'http' }));
        console.log(JSON.stringify({ level: 'warn', message: 'ICMP proxy disabled' }));
        console.log(JSON.stringify({ level: 'error', message: 'Unable to reach the origin service' }));
      }, 180);
      setTimeout(() => {
        console.log(JSON.stringify({ level: 'error', message: 'Register tunnel error', error: 'Unauthorized: Tunnel not found' }));
      }, 300);
      setInterval(() => {}, 1000);
    } else {
      console.log(JSON.stringify({ level: 'info', message: 'https://second-tunnel.trycloudflare.com', protocol: 'http2' }));
      setInterval(() => {}, 1000);
    }
    `
  );

  const tunnel = createTunnel();
  t.after(() => tunnel.killChild());

  const events = [];
  let resolveRotated;
  const rotatedPromise = new Promise((r) => { resolveRotated = r; });

  const initialUrl = await tunnel.startCloudflared({
    port: 3000,
    cloudflaredPath: mockBin,
    autoFaultDetectionAndUpdate: true,
    delay: 1000,
    afterFaultRetries: 3,
    publicCheckIntervalMs: 0,
    onEvent: (evt) => events.push(evt),
    successCallback: (newUrl) => resolveRotated(newUrl),
    faultCallback: (info) => {
      throw new Error(`Unexpected faultCallback: ${info.message}`);
    },
  });

  assert.equal(initialUrl, 'https://first-tunnel.trycloudflare.com');

  const rotatedUrl = await rotatedPromise;
  assert.equal(rotatedUrl, 'https://second-tunnel.trycloudflare.com');

  const status = tunnel.getStatus();
  assert.equal(status.status, 'running');
  assert.equal(status.url, 'https://second-tunnel.trycloudflare.com');
  assert.equal(status.previousUrl, 'https://first-tunnel.trycloudflare.com');
  assert.equal(status.restartCount, 1);
  assert.equal(status.protocol, 'http2');

  tunnel.killChild();
  assert.equal(tunnel.getStatus().status, 'stopped');

  const eventTypes = events.map((e) => e.type);
  assert.ok(eventTypes.includes('started'));
  assert.ok(eventTypes.includes('error'));
  assert.ok(eventTypes.includes('url_updated'));
  assert.ok(eventTypes.includes('stopped'));
});

test('invokes faultCallback on rapid crash-loop exceeding afterFaultRetries', async (t) => {
  const tmpDir = createTempDir();
  const stateFile = path.join(tmpDir, 'count.txt');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-crash',
    `
    import fs from 'node:fs';
    const stateFile = ${JSON.stringify(stateFile)};
    const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
    fs.writeFileSync(stateFile, String(count));

    if (count === 1) {
      console.log(JSON.stringify({ level: 'info', message: 'https://crash-loop.trycloudflare.com' }));
      setTimeout(() => {
        console.error('Connection terminated');
        process.exit(1);
      }, 80);
    } else {
      console.error('Connection terminated');
      process.exit(1);
    }
    `
  );

  const tunnel = createTunnel();
  t.after(() => tunnel.killChild());

  const events = [];
  let resolveFault;
  const faultPromise = new Promise((r) => { resolveFault = r; });

  const initialUrl = await tunnel.startCloudflared({
    port: 3000,
    cloudflaredPath: mockBin,
    autoFaultDetectionAndUpdate: true,
    delay: 1000,
    afterFaultRetries: 1,
    publicCheckIntervalMs: 0,
    onEvent: (evt) => events.push(evt),
    successCallback: () => {},
    faultCallback: (info) => resolveFault(info),
  });

  assert.equal(initialUrl, 'https://crash-loop.trycloudflare.com');

  const faultInfo = await faultPromise;
  assert.equal(faultInfo.retries, 1);
  assert.match(faultInfo.message, /Connection terminated|exited/i);
  assert.equal(tunnel.getStatus().status, 'failed');
  assert.ok(events.some((e) => e.type === 'fault'));
});

test('auto-retries startup 429 failures when startupRetries > 0', async (t) => {
  const tmpDir = createTempDir();
  const stateFile = path.join(tmpDir, 'attempt.txt');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-retry-429',
    `
    import fs from 'node:fs';
    const stateFile = ${JSON.stringify(stateFile)};
    const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
    fs.writeFileSync(stateFile, String(count));

    if (count === 1) {
      console.error('Error unmarshaling QuickTunnel response: status 429');
      process.exit(1);
    }
    console.log(JSON.stringify({ level: 'info', message: 'https://recovered-startup.trycloudflare.com' }));
    setInterval(() => {}, 1000);
    `
  );

  const tunnel = createTunnel();
  t.after(() => tunnel.killChild());

  const events = [];
  const url = await tunnel.startCloudflared({
    port: 3000,
    cloudflaredPath: mockBin,
    autoFaultDetectionAndUpdate: true,
    delay: 1000,
    startupRetries: 2,
    publicCheckIntervalMs: 0,
    onEvent: (evt) => events.push(evt),
    successCallback: () => {},
    faultCallback: () => {},
  });

  assert.equal(url, 'https://recovered-startup.trycloudflare.com');
  assert.ok(events.some((e) => e.type === 'error' && e.startupAttempt === 1));
  assert.ok(events.some((e) => e.type === 'started' && e.url === url));
  tunnel.killChild();
});

test('CLI --help, --version, and check --json', async (t) => {
  const helpRes = await runCli(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /cloudflaredjs start <port>/);
  assert.match(helpRes.stdout, /--publish/);

  const verRes = await runCli(['--version']);
  assert.equal(verRes.code, 0);
  assert.equal(verRes.stdout.trim(), '2.0.0');

  const tmpDir = createTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockBin = createMockBin(
    tmpDir,
    'cf-version',
    `
    if (process.argv.includes('--version')) {
      console.log('cloudflared version 2026.1.0 (built 2026-01-01)');
      process.exit(0);
    }
    process.exit(1);
    `
  );

  const checkRes = await runCli(['check', '--json', '--bin', mockBin]);
  assert.equal(checkRes.code, 0);
  const report = JSON.parse(checkRes.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.cloudflared.ok, true);
  assert.match(report.cloudflared.version, /2026\.1\.0/);
  assert.equal(report.dns.ok, true);
  const expectedRuntime = typeof globalThis.Bun !== 'undefined' ? 'bun' : 'node';
  assert.equal(report.runtime.name, expectedRuntime);
});

test('CLI start --publish sends PUT /_u/<key> on start and rotation and shuts down cleanly', async (t) => {
  const tmpDir = createTempDir();
  const stateFile = path.join(tmpDir, 'cli-count.txt');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const received = [];
  let resolveTwoPublished;
  const twoPublishedPromise = new Promise((r) => { resolveTwoPublished = r; });

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(body),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      if (received.length >= 2) {
        resolveTwoPublished();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port: workerPort } = server.address();

  const mockBin = createMockBin(
    tmpDir,
    'cf-cli',
    `
    import fs from 'node:fs';
    const stateFile = ${JSON.stringify(stateFile)};
    const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) + 1 : 1;
    fs.writeFileSync(stateFile, String(count));

    if (count === 1) {
      console.log(JSON.stringify({ level: 'info', message: 'https://cli-one.trycloudflare.com' }));
      setTimeout(() => {
        console.log(JSON.stringify({ level: 'error', message: 'Register tunnel error', error: 'Unauthorized: Tunnel not found' }));
      }, 250);
      setInterval(() => {}, 1000);
    } else {
      console.log(JSON.stringify({ level: 'info', message: 'https://cli-two.trycloudflare.com' }));
      setInterval(() => {}, 1000);
    }
    `
  );

  const cliProc = spawn(
    process.execPath,
    [
      CLI_PATH,
      'start',
      '4321',
      '--bin', mockBin,
      '--delay', '1000',
      '--retries', '2',
      '--public-interval', '0',
      '--publish', `http://127.0.0.1:${workerPort}`,
      '--key', 'demo',
      '--token', 'secret-tok',
      '--json',
    ],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  t.after(() => {
    try { cliProc.kill('SIGKILL'); } catch {}
  });

  let stdout = '';
  let stderr = '';
  cliProc.stdout.on('data', (d) => { stdout += d.toString(); });
  cliProc.stderr.on('data', (d) => { stderr += d.toString(); });

  await twoPublishedPromise;

  assert.equal(received.length, 2);
  assert.deepEqual(received[0], {
    method: 'PUT',
    url: '/_u/demo',
    auth: 'Bearer secret-tok',
    body: { url: 'https://cli-one.trycloudflare.com' },
  });
  assert.deepEqual(received[1], {
    method: 'PUT',
    url: '/_u/demo',
    auth: 'Bearer secret-tok',
    body: { url: 'https://cli-two.trycloudflare.com' },
  });

  // Give CLI a brief moment to emit the second 'published' NDJSON line
  await new Promise((r) => setTimeout(r, 50));

  const exitPromise = new Promise((resolve) => {
    cliProc.once('close', (code, signal) => resolve({ code, signal }));
  });
  cliProc.kill('SIGTERM');
  const exitRes = await exitPromise;
  assert.equal(exitRes.code, 0, `Expected clean exit 0, got code=${exitRes.code} signal=${exitRes.signal} stderr=${stderr}`);

  const lines = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.ok(lines.some((e) => e.type === 'started' && e.url === 'https://cli-one.trycloudflare.com'));
  assert.ok(lines.some((e) => e.type === 'url_updated' && e.url === 'https://cli-two.trycloudflare.com'));
  assert.equal(lines.filter((e) => e.type === 'published').length, 2);
});

test('CLI validates argument edge cases and emits JSON fatal errors in --json mode', async () => {
  const cases = [
    { args: ['start', '3000', '--key', 'demo'], match: /--key requires --publish or --stable/ },
    { args: ['start', '3000', '--publish=', '--key=demo'], match: /--publish must be a non-empty/ },
    { args: ['start', '3000', '--publish='], match: /--publish must be a non-empty/ },
    { args: ['start', '3000', '--publish=ftp://worker.example.com'], match: /Invalid --publish URL protocol/ },
    { args: ['start', '3000', '--publish=not-a-url'], match: /Invalid --publish URL/ },
    { args: ['start', '3000', '--publish', 'ftp://worker.example.com', '--key', 'demo'], match: /Invalid --publish URL protocol/ },
    { args: ['start', '3000', '--publish', 'not-a-url', '--key', 'demo'], match: /Invalid --publish URL/ },
    { args: ['start', '3000', '--stable', '--key=_u'], match: /Invalid --key/ },
    { args: ['start', '3000', '--stable', '--key=_health'], match: /Invalid --key/ },
    { args: ['start', '3000', '--stable', '--key=bad key'], match: /Invalid --key/ },
    { args: ['start', '3000', '--stable=true'], match: /does not take a value/ },
    { args: ['start', '3000', '--delay='], match: /Invalid delay/ },
    { args: ['start', '3000.5'], match: /Invalid port/ },
    { args: ['start', '65536'], match: /Invalid port/ },
    { args: ['start', '3000', '--unknown'], match: /Unknown option: --unknown/ },
    { args: ['start', '3000', '--json=false'], match: /does not take a value/ },
    { args: ['check', '--port', '3000'], match: /not valid with "check"/ },
  ];

  for (const c of cases) {
    const res = await runCli(c.args);
    assert.equal(res.code, 1, `Expected exit 1 for ${c.args.join(' ')}`);
    assert.match(res.stderr, c.match, `Unexpected stderr for ${c.args.join(' ')}`);
  }

  const jsonErrRes = await runCli(['start', '3000', '--delay=', '--json']);
  assert.equal(jsonErrRes.code, 1);
  assert.equal(jsonErrRes.stderr.trim(), '');
  const fatalEvt = JSON.parse(jsonErrRes.stdout.trim());
  assert.equal(fatalEvt.type, 'fatal');
  assert.match(fatalEvt.error, /Invalid delay/);
});

test('CLI supports --flag=val syntax, strips trailing slashes on --publish, and runs --exec safely with --json', async (t) => {
  const tmpDir = createTempDir();
  const execLogFile = path.join(tmpDir, 'exec-hook.log');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const receivedUrls = [];
  let resolvePublished;
  const publishedPromise = new Promise((r) => { resolvePublished = r; });

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      receivedUrls.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      resolvePublished();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port: workerPort } = server.address();

  const mockBin = createMockBin(
    tmpDir,
    'cf-exec',
    `
    console.log(JSON.stringify({ level: 'info', message: 'https://exec-test.trycloudflare.com' }));
    setInterval(() => {}, 1000);
    `
  );

  const hookScript = path.join(tmpDir, 'hook.mjs');
  fs.writeFileSync(
    hookScript,
    `
    import fs from 'node:fs';
    console.log('hook-stdout-should-go-to-stderr');
    fs.writeFileSync(${JSON.stringify(execLogFile)}, JSON.stringify({
      arg: process.argv[2],
      env: process.env.CLOUDFLARED_URL,
    }));
    `,
    'utf8'
  );

  const cliProc = spawn(
    process.execPath,
    [
      CLI_PATH,
      'start',
      '--port=4567',
      `--bin=${mockBin}`,
      '--delay=1000',
      '--public-interval=0',
      `--publish=http://127.0.0.1:${workerPort}///`,
      '--key=my_key',
      `--exec=${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)} {url}`,
      '--json',
    ],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  t.after(() => {
    try { cliProc.kill('SIGKILL'); } catch {}
  });

  let stdout = '';
  let stderr = '';
  cliProc.stdout.on('data', (d) => { stdout += d.toString(); });
  cliProc.stderr.on('data', (d) => { stderr += d.toString(); });

  await publishedPromise;
  await new Promise((r) => {
    const check = () => (
      fs.existsSync(execLogFile) && stderr.includes('hook-stdout-should-go-to-stderr')
        ? r()
        : setTimeout(check, 25)
    );
    check();
  });

  const exitPromise = new Promise((resolve) => {
    cliProc.once('close', (code, signal) => resolve({ code, signal }));
  });
  cliProc.kill('SIGTERM');
  const exitRes = await exitPromise;
  assert.equal(exitRes.code, 0);

  assert.deepEqual(receivedUrls, [
    { url: '/_u/my_key', body: { url: 'https://exec-test.trycloudflare.com' } },
  ]);

  const hookRecord = JSON.parse(fs.readFileSync(execLogFile, 'utf8'));
  assert.deepEqual(hookRecord, {
    arg: 'https://exec-test.trycloudflare.com',
    env: 'https://exec-test.trycloudflare.com',
  });

  assert.match(stderr, /hook-stdout-should-go-to-stderr/);
  const events = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(events.some((e) => e.type === 'started' && e.url === 'https://exec-test.trycloudflare.com'));
  assert.ok(events.some((e) => e.type === 'published' && e.endpoint.endsWith('/_u/my_key')));
});

test('CLI start --stable auto-derives key from cwd + port and emits proxyUrl and pagesUrl', async (t) => {
  const tmpDir = createTempDir();
  const projectDir = path.join(tmpDir, 'My Cool App!');
  fs.mkdirSync(projectDir);
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const received = [];
  let resolvePublished;
  const publishedPromise = new Promise((r) => { resolvePublished = r; });

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      resolvePublished();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port: workerPort } = server.address();
  const publishBase = `http://127.0.0.1:${workerPort}`;
  const pagesBase = 'https://cfjs-test.pages.dev';

  const mockBin = createMockBin(
    tmpDir,
    'cf-stable',
    `
    console.log(JSON.stringify({ level: 'info', message: 'https://stable-test.trycloudflare.com' }));
    setInterval(() => {}, 1000);
    `
  );

  const cliProc = spawn(
    process.execPath,
    [
      CLI_PATH,
      'start',
      '3456',
      '--bin', mockBin,
      '--delay', '1000',
      '--public-interval', '0',
      '--stable',
      '--json',
    ],
    {
      cwd: projectDir,
      env: {
        ...process.env,
        CFJS_PUBLISH_URL: `${publishBase}/`,
        CFJS_PAGES_URL: `${pagesBase}/`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  t.after(() => {
    try { cliProc.kill('SIGKILL'); } catch {}
  });

  let stdout = '';
  let stderr = '';
  cliProc.stdout.on('data', (d) => { stdout += d.toString(); });
  cliProc.stderr.on('data', (d) => { stderr += d.toString(); });

  await publishedPromise;
  await new Promise((r) => setTimeout(r, 50));

  const exitPromise = new Promise((resolve) => {
    cliProc.once('close', (code, signal) => resolve({ code, signal }));
  });
  cliProc.kill('SIGTERM');
  const exitRes = await exitPromise;
  assert.equal(exitRes.code, 0, `stderr=${stderr}`);

  assert.deepEqual(received, [
    {
      method: 'PUT',
      url: '/_u/My-Cool-App-3456',
      body: { url: 'https://stable-test.trycloudflare.com' },
    },
  ]);

  const events = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const pubEvt = events.find((e) => e.type === 'published');
  assert.ok(pubEvt);
  assert.equal(pubEvt.url, 'https://stable-test.trycloudflare.com');
  assert.equal(pubEvt.key, 'My-Cool-App-3456');
  assert.equal(pubEvt.proxyUrl, `${publishBase}/My-Cool-App-3456`);
  assert.equal(pubEvt.pagesUrl, `${pagesBase}/My-Cool-App-3456`);
  assert.equal(pubEvt.status, 200);
});

test('CLI start bare --publish --key custom-app uses default worker URL and prints proxy + pages URLs', async (t) => {
  const tmpDir = createTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const received = [];
  let resolvePublished;
  const publishedPromise = new Promise((r) => { resolvePublished = r; });

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      resolvePublished();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port: workerPort } = server.address();
  const publishBase = `http://127.0.0.1:${workerPort}`;

  const mockBin = createMockBin(
    tmpDir,
    'cf-bare-pub',
    `
    console.log(JSON.stringify({ level: 'info', message: 'https://bare-pub.trycloudflare.com' }));
    setInterval(() => {}, 1000);
    `
  );

  const cliProc = spawn(
    process.execPath,
    [
      CLI_PATH,
      'start',
      '5678',
      '--bin', mockBin,
      '--delay', '1000',
      '--public-interval', '0',
      '--publish',
      '--key', 'custom-app',
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CFJS_PUBLISH_URL: publishBase,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  t.after(() => {
    try { cliProc.kill('SIGKILL'); } catch {}
  });

  let stdout = '';
  let stderr = '';
  cliProc.stdout.on('data', (d) => { stdout += d.toString(); });
  cliProc.stderr.on('data', (d) => { stderr += d.toString(); });

  await publishedPromise;
  await new Promise((r) => setTimeout(r, 50));

  const exitPromise = new Promise((resolve) => {
    cliProc.once('close', (code, signal) => resolve({ code, signal }));
  });
  cliProc.kill('SIGTERM');
  const exitRes = await exitPromise;
  assert.equal(exitRes.code, 0, `stderr=${stderr}`);

  assert.deepEqual(received, [
    {
      method: 'PUT',
      url: '/_u/custom-app',
      body: { url: 'https://bare-pub.trycloudflare.com' },
    },
  ]);

  assert.match(stdout, new RegExp(`${publishBase}/custom-app`));
  assert.match(stdout, /https:\/\/cfjs-dci\.pages\.dev\/custom-app/);
});
