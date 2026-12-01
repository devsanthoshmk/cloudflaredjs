#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import path from 'node:path';
import { createTunnel } from '../main.js';

const PKG = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8')
);

const DEFAULT_PUBLISH_URL = (
  process.env.CFJS_PUBLISH_URL || 'https://cfjs.sanpro.workers.dev'
).replace(/\/+$/, '');
const DEFAULT_PAGES_URL = (
  process.env.CFJS_PAGES_URL || 'https://cfjs-dci.pages.dev'
).replace(/\/+$/, '');
const KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(['_u', '_health']);

const HELP_TEXT = `cloudflaredjs v${PKG.version} - Persistent Cloudflare Quick Tunnel CLI

Usage:
  cloudflaredjs start <port> [options]
  cloudflaredjs check [options]
  cfjs <command> [options]

Commands:
  start <port>              Start a persistent trycloudflare.com tunnel for a local port
  check                     Verify runtime, cloudflared binary, and trycloudflare.com DNS

Start Options:
  -p, --port <port>         Local port to expose (1-65535)
  --delay <ms>              Health check / base retry delay in ms (default: 8000)
  --retries <n>             Max recovery retries after faults (default: 10)
  --timeout <ms>            Startup timeout in ms (default: 30000)
  --public-interval <ms>    Public edge fallback check interval in ms (default: 60000)
  --protocol <mode>         Transport protocol: auto | quic | http2 (default: auto)
  --bin <path>              Path to cloudflared executable (default: cloudflared)
  --stable                  Publish to default stable Worker & Pages URLs
  --publish [workerUrl]     Publish tunnel URL (default: ${DEFAULT_PUBLISH_URL})
  --key <key>               Key name for --stable/--publish (default: <dir>-<port>)
  --token <apiToken>        Bearer token for --publish (or set CFJS_API_TOKEN)
  --exec <command>          Run shell command on start/rotation (CLOUDFLARED_URL & {url})
  --verbose                 Enable verbose logging
  --json                    Emit newline-delimited JSON events to stdout

Check Options:
  --bin <path>              Path to cloudflared executable (default: cloudflared)
  --json                    Output check results as JSON

General Options:
  -h, --help                Show this help message
  -v, --version             Show CLI version
`;

const BOOLEAN_FLAGS = new Set(['help', 'version', 'verbose', 'json', 'stable']);
const VALUE_FLAGS = new Set([
  'port',
  'delay',
  'retries',
  'timeout',
  'public-interval',
  'protocol',
  'bin',
  'publish',
  'key',
  'token',
  'exec',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      flags.version = true;
      continue;
    }

    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      const key = eqIdx !== -1 ? arg.slice(2, eqIdx) : arg.slice(2);

      if (BOOLEAN_FLAGS.has(key)) {
        if (eqIdx !== -1) {
          throw new Error(`Option --${key} does not take a value`);
        }
        flags[key] = true;
        continue;
      }

      if (!VALUE_FLAGS.has(key)) {
        throw new Error(`Unknown option: --${key}`);
      }

      if (eqIdx !== -1) {
        flags[key] = arg.slice(eqIdx + 1);
      } else if (key === 'publish') {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          flags.publish = true;
        } else {
          flags.publish = next;
          i++;
        }
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new Error(`Missing value for option --${key}`);
        }
        flags[key] = next;
        i++;
      }
      continue;
    }

    if (arg === '-p') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error('Missing value for option -p');
      }
      flags.port = next;
      i++;
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }

    positionals.push(arg);
  }

  return { positionals, flags };
}

function parseIntOption(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const trimmed = String(value).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  return num;
}

function emitJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function checkBinary(binPath) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const proc = spawn(binPath, ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGTERM'); } catch {}
      resolve({ ok: false, bin: binPath, version: null, error: 'Timed out waiting for cloudflared --version' });
    }, 5000);
    if (typeof timer.unref === 'function') timer.unref();

    proc.stdout?.on('data', (d) => { stdout += d.toString(); });
    proc.stderr?.on('data', (d) => { stderr += d.toString(); });

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, bin: binPath, version: null, error: err.message });
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const output = (stdout || stderr).trim();
      if (code === 0) {
        resolve({ ok: true, bin: binPath, version: output || 'unknown', error: null });
      } else {
        resolve({
          ok: false,
          bin: binPath,
          version: null,
          error: output || `Exited with code ${code}`,
        });
      }
    });
  });
}

async function runCheck(positionals, flags) {
  if (positionals.length > 1) {
    throw new Error(`Unexpected argument: ${positionals[1]}`);
  }
  const checkAllowed = new Set(['bin', 'json', 'help', 'version']);
  for (const flag of Object.keys(flags)) {
    if (!checkAllowed.has(flag)) {
      throw new Error(`Option --${flag} is not valid with "check"`);
    }
  }
  if (flags.bin !== undefined && !flags.bin.trim()) {
    throw new Error('--bin must be a non-empty path.');
  }
  const binPath = flags.bin?.trim() || 'cloudflared';
  const runtime = typeof globalThis.Bun !== 'undefined'
    ? { name: 'bun', version: globalThis.Bun.version }
    : { name: 'node', version: process.version };

  const [cloudflared, dnsResult] = await Promise.all([
    checkBinary(binPath),
    dns.resolve('trycloudflare.com')
      .then((addresses) => ({ ok: true, host: 'trycloudflare.com', addresses, error: null }))
      .catch((err) => ({ ok: false, host: 'trycloudflare.com', addresses: [], error: err.message })),
  ]);

  const ok = Boolean(cloudflared.ok && dnsResult.ok);
  const report = { ok, runtime, cloudflared, dns: dnsResult };

  if (flags.json) {
    emitJson(report);
  } else {
    console.log(`Runtime:     ${runtime.name} ${runtime.version}`);
    console.log(
      `cloudflared: ${cloudflared.ok ? `OK (${cloudflared.version})` : `FAIL (${cloudflared.error})`}`
    );
    console.log(
      `DNS check:   ${dnsResult.ok ? `OK (trycloudflare.com -> ${dnsResult.addresses.join(', ')})` : `FAIL (${dnsResult.error})`}`
    );
  }

  process.exitCode = ok ? 0 : 1;
}

async function publishUrl({ workerUrl, key, token, url, jsonMode }) {
  const base = workerUrl.replace(/\/+$/, '');
  const encodedKey = encodeURIComponent(key);
  const endpoint = `${base}/_u/${encodedKey}`;
  const proxyUrl = `${base}/${encodedKey}`;
  const pagesUrl = `${DEFAULT_PAGES_URL}/${encodedKey}`;
  const headers = { 'content-type': 'application/json' };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  try {
    const res = await fetch(endpoint, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ url }),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const errMsg = `HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ''}`;
      if (jsonMode) {
        emitJson({
          type: 'publish_error',
          time: new Date().toISOString(),
          url,
          key,
          endpoint,
          status: res.status,
          error: errMsg,
        });
      } else {
        console.error(`[cloudflaredjs] Publish failed (${endpoint}): ${errMsg}`);
      }
      return;
    }

    if (jsonMode) {
      emitJson({
        type: 'published',
        time: new Date().toISOString(),
        url,
        key,
        endpoint,
        proxyUrl,
        pagesUrl,
        status: res.status,
      });
    } else {
      console.log(`[cloudflaredjs] Published (${key}) -> ${proxyUrl}`);
      console.log(`[cloudflaredjs] Pages viewer -> ${pagesUrl}`);
    }
  } catch (err) {
    if (jsonMode) {
      emitJson({
        type: 'publish_error',
        time: new Date().toISOString(),
        url,
        key,
        endpoint,
        error: err.message,
      });
    } else {
      console.error(`[cloudflaredjs] Publish error (${endpoint}): ${err.message}`);
    }
  }
}

function deriveDefaultKey(port) {
  const rawBase = path.basename(process.cwd()) || 'cfjs';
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

const SAFE_TUNNEL_URL_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i;

function runExecHook({ command, url, jsonMode, onProc }) {
  return new Promise((resolve) => {
    if (command.includes('{url}') && !SAFE_TUNNEL_URL_RE.test(url)) {
      const msg = `Refusing to interpolate unexpected tunnel URL into --exec command: ${url}`;
      if (jsonMode) {
        emitJson({
          type: 'exec_error',
          time: new Date().toISOString(),
          url,
          error: msg,
        });
      } else {
        console.error(`[cloudflaredjs] ${msg}`);
      }
      resolve();
      return;
    }

    const resolvedCmd = command.replaceAll('{url}', url);
    const proc = spawn(resolvedCmd, {
      shell: true,
      env: { ...process.env, CLOUDFLARED_URL: url },
      stdio: jsonMode ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    onProc?.(proc);

    if (jsonMode) {
      proc.stdout?.on('data', (chunk) => process.stderr.write(chunk));
      proc.stderr?.on('data', (chunk) => process.stderr.write(chunk));
    }

    proc.on('error', (err) => {
      onProc?.(null);
      if (jsonMode) {
        emitJson({
          type: 'exec_error',
          time: new Date().toISOString(),
          url,
          error: err.message,
        });
      } else {
        console.error(`[cloudflaredjs] Exec hook error: ${err.message}`);
      }
      resolve();
    });

    proc.on('close', (code) => {
      onProc?.(null);
      if (code !== 0) {
        if (jsonMode) {
          emitJson({
            type: 'exec_error',
            time: new Date().toISOString(),
            url,
            exitCode: code,
            error: `Command exited with code ${code}`,
          });
        } else {
          console.error(`[cloudflaredjs] Exec hook exited with code ${code}`);
        }
      }
      resolve();
    });
  });
}

async function runStart(positionals, flags) {
  if (positionals.length > 2) {
    throw new Error(`Unexpected argument: ${positionals[2]}`);
  }
  const rawPort = flags.port ?? positionals[1];
  if (rawPort === undefined) {
    throw new Error('Missing port. Usage: cloudflaredjs start <port>');
  }
  const port = parseIntOption(rawPort, 'port', { min: 1, max: 65535 });
  const delay = flags.delay !== undefined ? parseIntOption(flags.delay, 'delay', { min: 0 }) : 8000;
  const afterFaultRetries = flags.retries !== undefined ? parseIntOption(flags.retries, 'retries', { min: 0 }) : 10;
  const startupTimeoutMs = flags.timeout !== undefined ? parseIntOption(flags.timeout, 'timeout', { min: 1 }) : 30000;
  const publicCheckIntervalMs = flags['public-interval'] !== undefined
    ? parseIntOption(flags['public-interval'], 'public-interval', { min: 0 })
    : 60000;

  const protocol = flags.protocol;
  if (protocol !== undefined && !['auto', 'quic', 'http2'].includes(protocol)) {
    throw new Error(`Invalid protocol "${protocol}". Expected auto, quic, or http2.`);
  }

  if (flags.bin !== undefined && !flags.bin.trim()) {
    throw new Error('--bin must be a non-empty path.');
  }
  const cloudflaredPath = flags.bin?.trim() || 'cloudflared';

  const hasStable = Boolean(flags.stable);
  const hasPublish = flags.publish !== undefined;
  const hasKey = flags.key !== undefined;
  const wantsPublish = hasStable || hasPublish;
  if (hasKey && !wantsPublish) {
    throw new Error('--key requires --publish or --stable.');
  }

  let publish;
  let key;
  if (wantsPublish) {
    if (flags.publish === true) {
      publish = DEFAULT_PUBLISH_URL;
    } else if (hasPublish) {
      const trimmedPublish = flags.publish.trim();
      if (!trimmedPublish) {
        throw new Error('--publish must be a non-empty http(s) URL.');
      }
      publish = trimmedPublish.toLowerCase() === 'default'
        ? DEFAULT_PUBLISH_URL
        : trimmedPublish;
    } else {
      publish = DEFAULT_PUBLISH_URL;
    }

    let parsedPublish;
    try {
      parsedPublish = new URL(publish);
    } catch {
      throw new Error(`Invalid --publish URL: ${publish}`);
    }
    if (parsedPublish.protocol !== 'http:' && parsedPublish.protocol !== 'https:') {
      throw new Error(`Invalid --publish URL protocol "${parsedPublish.protocol}". Expected http: or https:.`);
    }
    publish = publish.replace(/\/+$/, '');

    if (hasKey) {
      key = flags.key.trim();
      if (!key || !KEY_RE.test(key) || RESERVED_KEYS.has(key)) {
        throw new Error(
          'Invalid --key. Use 1-64 characters matching [a-zA-Z0-9_-] (cannot be _u or _health).'
        );
      }
    } else {
      key = deriveDefaultKey(port);
    }
  }

  if (flags.exec !== undefined && !flags.exec.trim()) {
    throw new Error('--exec must be a non-empty command.');
  }
  const token = flags.token ?? process.env.CFJS_API_TOKEN;
  const execCommand = flags.exec;
  const jsonMode = Boolean(flags.json);
  const verbose = Boolean(flags.verbose);

  const tunnel = createTunnel();
  let shuttingDown = false;
  let activeExecProc = null;
  let hookQueue = Promise.resolve();

  const enqueueHooks = (url) => {
    hookQueue = hookQueue.then(async () => {
      try {
        if (shuttingDown) return;
        if (publish && key) {
          await publishUrl({ workerUrl: publish, key, token, url, jsonMode });
        }
        if (execCommand && !shuttingDown) {
          await runExecHook({
            command: execCommand,
            url,
            jsonMode,
            onProc: (proc) => { activeExecProc = proc; },
          });
        }
      } catch (err) {
        if (jsonMode) {
          emitJson({
            type: 'hook_error',
            time: new Date().toISOString(),
            url,
            error: err.message,
          });
        } else {
          console.error(`[cloudflaredjs] Hook error: ${err.message}`);
        }
      }
    });
    return hookQueue;
  };

  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (!jsonMode) {
      console.log(`\n[cloudflaredjs] Received ${signal}, shutting down tunnel...`);
    }
    if (activeExecProc) {
      try { activeExecProc.kill('SIGTERM'); } catch {}
      activeExecProc = null;
    }
    tunnel.killChild();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  try {
    const initialUrl = await tunnel.startCloudflared({
      port,
      verbose,
      autoFaultDetectionAndUpdate: true,
      delay,
      afterFaultRetries,
      startupTimeoutMs,
      publicCheckIntervalMs,
      cloudflaredPath,
      protocol,
      onEvent: (evt) => {
        if (jsonMode) {
          emitJson(evt);
        } else if (evt.type === 'network_down') {
          console.warn(`[cloudflaredjs] Network down: ${evt.error}`);
        } else if (evt.type === 'network_restored') {
          console.log('[cloudflaredjs] Network restored.');
        } else if (evt.type === 'error' && evt.error) {
          console.warn(`[cloudflaredjs] Tunnel error: ${evt.error}`);
        }
      },
      successCallback: (newUrl) => {
        if (!jsonMode) {
          console.log(`[cloudflaredjs] Tunnel URL rotated: ${newUrl}`);
        }
        enqueueHooks(newUrl);
      },
      faultCallback: (info) => {
        if (!jsonMode) {
          console.error(`[cloudflaredjs] Tunnel failed after ${info.retries} retries: ${info.message}`);
        }
        tunnel.killChild();
        process.exit(1);
      },
    });

    if (!jsonMode) {
      console.log(`[cloudflaredjs] Tunnel active: ${initialUrl} -> http://localhost:${port}`);
    }
    await enqueueHooks(initialUrl);
  } catch (err) {
    if (!shuttingDown) {
      if (jsonMode) {
        emitJson({
          type: 'fatal',
          time: new Date().toISOString(),
          port,
          error: err.message,
        });
      } else {
        console.error(`[cloudflaredjs] Failed to start tunnel: ${err.message}`);
      }
      tunnel.killChild();
      process.exit(1);
    }
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));

  if (flags.help || (positionals.length === 0 && !flags.version)) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  if (flags.version) {
    process.stdout.write(`${PKG.version}\n`);
    return;
  }

  const command = positionals[0];
  if (command === 'check') {
    await runCheck(positionals, flags);
    return;
  }
  if (command === 'start') {
    await runStart(positionals, flags);
    return;
  }

  throw new Error(`Unknown command: ${command}. Run "cloudflaredjs --help" for usage.`);
}

main().catch((err) => {
  if (process.argv.includes('--json')) {
    emitJson({
      type: 'fatal',
      time: new Date().toISOString(),
      error: err.message,
    });
  } else {
    console.error(`[cloudflaredjs] ${err.message}`);
  }
  process.exit(1);
});
