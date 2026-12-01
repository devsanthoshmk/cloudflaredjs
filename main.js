/**
 * @file This module provides a wrapper around the 'cloudflared' binary
 * to create and manage a persistent tunnel from a local port to a
 * public trycloudflare.com URL. It consumes `cloudflared --output json`
 * logs, monitors local metrics readiness with edge-case public probing,
 * handles startup and runtime errors, and exposes structured status/events.
 */

import { spawn, exec } from 'child_process';
import { createInterface } from 'readline';
import * as fs from 'node:fs';
import dns from 'node:dns/promises';
import net from 'node:net';

const TRYCLOUDFLARE_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

// Immediate fatal/invalidated tunnel errors: cannot self-heal on same tunnel instance
const IMMEDIATE_FATAL_PATTERNS = [
    'Unauthorized: Tunnel not found',
    'Register tunnel error',
    'Unregistered tunnel connection',
    'no more connections active and exiting',
    'failed to request quick Tunnel',
    'quick tunnel provisioning failed',
    'Tunnelstore request failed',
    'Error unmarshaling QuickTunnel response',
    'failed to unmarshal quick Tunnel',
    'Too Many Requests',
    'status 429',
    'error code: 1015',
    'Connection terminated',
    'socket: too many open files',
    'Connection already registered',
];

// Transient/connectivity errors: may self-heal (e.g. QUIC -> HTTP/2 fallback),
// escalate to tunnel rotation only if they persist without recovery.
const TRANSIENT_TUNNEL_PATTERNS = [
    'Retrying connection',
    'Failed to dial',
    'Serve tunnel error',
    'Unable to establish connection',
    'edge discovery: error looking up Cloudflare edge IPs',
    'DialContext error',
    'Failed to refresh DNS local resolver',
    'timeout: handshake did not complete in time',
];

// Benign/per-request errors: tunnel itself is alive; origin or client caused the error.
const IGNORED_ERROR_PATTERNS = [
    'Incoming request ended abruptly',
    'context canceled',
    'Unable to reach the origin service',
    'ICMP proxy',
    'failed to sufficiently increase receive buffer size',
    'Cannot determine default origin certificate path',
    'malformed HTTP response',
    'x509:',
    'remote error: tls:',
];

const RATE_LIMIT_PATTERNS = [
    '429',
    'too many requests',
    'tunnelstore request failed',
    'error code: 1015',
    'error unmarshaling quicktunnel response',
];

function checkTcpPort(host, port, timeoutMs) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let done = false;
        const finish = (open) => {
            if (done) return;
            done = true;
            socket.destroy();
            resolve(open);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
        socket.connect(Number(port), host);
    });
}

async function isLocalPortOpen(port, timeoutMs = 1500) {
    const [v4, v6] = await Promise.all([
        checkTcpPort('127.0.0.1', port, timeoutMs),
        checkTcpPort('::1', port, timeoutMs),
    ]);
    return v4 || v6;
}

function normalizeMetricsHost(hostPort) {
    if (hostPort.startsWith('0.0.0.0:')) {
        return `127.0.0.1:${hostPort.slice('0.0.0.0:'.length)}`;
    }
    if (hostPort.startsWith('[::]:')) {
        return `[::1]:${hostPort.slice('[::]:'.length)}`;
    }
    return hostPort;
}

function isRateLimitMessage(text) {
    if (!text) return false;
    const lower = String(text).toLowerCase();
    return RATE_LIMIT_PATTERNS.some((pat) => lower.includes(pat));
}

function isRetryableStartupError(message) {
    if (!message) return false;
    if (isRateLimitMessage(message)) return true;
    const lower = String(message).toLowerCase();
    return (
        lower.includes('failed to request quick tunnel') ||
        lower.includes('failed to unmarshal quick tunnel') ||
        lower.includes('failed to start within') ||
        lower.includes('failed to produce a trycloudflare.com url')
    );
}

/**
 * Creates a new tunnel manager instance.
 *
 * @returns {{startCloudflared: Function, killChild: Function, getStatus: Function}}
 */
export function createTunnel() {

    /** @type {import('child_process').ChildProcess | null} */
    let child = null;

    /** @type {object} */
    const args = {};

    /** @type {NodeJS.Timeout | null} */
    let retryInterval = null;

    /** @type {NodeJS.Timeout | null} */
    let startupTimer = null;

    /** @type {NodeJS.Timeout | null} */
    let transientTimer = null;

    let currentUrl = null;
    let previousUrl = null;
    let metricsBaseUrl = null;
    let hasRegisteredConnection = false;
    let tunnelProvenHealthy = false;
    let urlFoundAt = 0;
    let lastPublicCheckAt = 0;
    let tunnelGeneration = 0;
    let manuallyStopped = false;
    let recovering = false;
    let globalFaultRetries = 0;
    let consecutiveReadyFailures = 0;
    let consecutiveFetchFailures = 0;
    let transientErrorCount = 0;
    let cleanupRegistered = false;
    let activeRlOut = null;
    let activeRlErr = null;
    const activeSleeps = new Set();

    const state = {
        status: 'idle',
        port: null,
        url: null,
        previousUrl: null,
        protocol: null,
        lastError: null,
        restartCount: 0,
        updatedAt: null,
    };

    const emitEvent = (type, extra = {}) => {
        const evt = {
            type,
            time: new Date().toISOString(),
            port: state.port,
            url: state.url,
            previousUrl: state.previousUrl,
            status: state.status,
            ...extra,
        };
        if (typeof args.onEvent === 'function') {
            try {
                args.onEvent(evt);
            } catch {}
        }
        return evt;
    };

    const setState = (patch) => {
        Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    };

    const onSigInt = () => {
        killChild();
        if (process.listenerCount('SIGINT') === 0) {
            try { process.kill(process.pid, 'SIGINT'); } catch {}
        }
    };
    const onSigTerm = () => {
        killChild();
        if (process.listenerCount('SIGTERM') === 0) {
            try { process.kill(process.pid, 'SIGTERM'); } catch {}
        }
    };
    const onExit = () => { killChild(); };

    function registerProcessCleanup() {
        if (cleanupRegistered) return;
        cleanupRegistered = true;
        process.on('SIGINT', onSigInt);
        process.on('SIGTERM', onSigTerm);
        process.on('exit', onExit);
    }

    function unregisterProcessCleanup() {
        if (!cleanupRegistered) return;
        cleanupRegistered = false;
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        process.off('exit', onExit);
    }

    function closeReadlines() {
        if (activeRlOut) {
            try { activeRlOut.close(); } catch {}
            activeRlOut = null;
        }
        if (activeRlErr) {
            try { activeRlErr.close(); } catch {}
            activeRlErr = null;
        }
    }

    function stopHealthCheck() {
        if (retryInterval) {
            clearTimeout(retryInterval);
            retryInterval = null;
        }
    }

    function clearStartupTimer() {
        if (startupTimer) {
            clearTimeout(startupTimer);
            startupTimer = null;
        }
    }

    function clearTransientTimer() {
        if (transientTimer) {
            clearTimeout(transientTimer);
            transientTimer = null;
        }
        transientErrorCount = 0;
    }

    function markTunnelHealthy() {
        if (!tunnelProvenHealthy) {
            tunnelProvenHealthy = true;
            globalFaultRetries = 0;
        }
    }

    function terminateChildProcess() {
        clearStartupTimer();
        clearTransientTimer();
        closeReadlines();

        const proc = child;
        child = null;
        if (!proc) return;

        const pid = proc.pid;
        if (args.verbose === true) {
            console.log(`[cloudflared-js] Attempting to kill child (pid=${pid})`);
        }

        if (pid) {
            try {
                if (process.platform === 'win32') {
                    exec(`taskkill /PID ${pid} /T /F`, (err) => {
                        if (args.verbose === true) {
                            if (err) console.error('[cloudflared-js] taskkill error:', err);
                            else console.log('[cloudflared-js] taskkill executed');
                        }
                    });
                } else {
                    process.kill(-pid, 'SIGTERM');
                    if (args.verbose === true) console.log('[cloudflared-js] Sent SIGTERM to process group');
                    const forceTimer = setTimeout(() => {
                        try {
                            process.kill(-pid, 0);
                            process.kill(-pid, 'SIGKILL');
                        } catch {}
                    }, 2000);
                    if (typeof forceTimer.unref === 'function') forceTimer.unref();
                }
            } catch (e) {
                if (args.verbose === true) console.warn('[cloudflared-js] kill process group failed, killing child directly', e);
                try { proc.kill('SIGTERM'); } catch {}
            }
        } else {
            try { proc.kill('SIGTERM'); } catch {}
        }
    }

    /**
     * Parses a cloudflared JSON or fallback plain-text log line.
     */
    function parseLine(line) {
        try {
            const obj = JSON.parse(line);
            return {
                isJson: true,
                obj,
                level: String(obj.level || '').toLowerCase(),
                message: String(obj.message || ''),
                error: String(obj.error || ''),
                hardFail: obj.hard_fail === true,
                suggestedProtocol: obj.suggested_protocol || null,
                protocol: obj.protocol || null,
                originService: obj.originService || null,
                dest: obj.dest || null,
                reqType: obj.type || null,
                connIndex: obj.connIndex,
                raw: line,
            };
        } catch {
            return {
                isJson: false,
                obj: null,
                level: '',
                message: line,
                error: '',
                hardFail: line.includes('hard_fail=true'),
                suggestedProtocol: null,
                protocol: null,
                originService: null,
                dest: null,
                reqType: null,
                connIndex: undefined,
                raw: line,
            };
        }
    }

    /**
     * Classifies a parsed log entry according to cloudflared's documented JSON & error schema.
     * Returns { kind: 'ignore' | 'healthy' | 'transient' | 'fatal', reason: string | null }
     */
    function classifyLog(parsed) {
        const combined = `${parsed.message} ${parsed.error}`.trim();
        if (!combined) return { kind: 'ignore', reason: null };

        // Healthy / recovery confirmation signals from cloudflared
        if (
            parsed.message === 'Registered tunnel connection' ||
            parsed.message.includes('Switching to fallback protocol')
        ) {
            return { kind: 'healthy', reason: null };
        }

        // Ignore per-request HTTP/origin proxy logs (tunnel connection is healthy)
        if (parsed.originService || parsed.dest || parsed.reqType === 'http') {
            return { kind: 'ignore', reason: null };
        }

        // Ignore documented non-tunnel-fatal system/origin messages
        for (const ignored of IGNORED_ERROR_PATTERNS) {
            if (combined.includes(ignored)) {
                return { kind: 'ignore', reason: null };
            }
        }

        // Connectivity precheck JSON handling (only fatal if hard_fail === true)
        if (parsed.message === 'precheck' || parsed.message === 'precheck complete') {
            if (parsed.hardFail) {
                return { kind: 'fatal', reason: 'Connectivity pre-check reported hard_fail=true' };
            }
            return { kind: 'ignore', reason: null };
        }

        if (parsed.level === 'fatal' || parsed.hardFail) {
            return { kind: 'fatal', reason: combined };
        }

        for (const pat of IMMEDIATE_FATAL_PATTERNS) {
            if (combined.includes(pat)) {
                return { kind: 'fatal', reason: combined };
            }
        }

        for (const pat of TRANSIENT_TUNNEL_PATTERNS) {
            if (combined.includes(pat)) {
                return { kind: 'transient', reason: combined };
            }
        }

        if (parsed.isJson && parsed.level === 'error') {
            return { kind: 'transient', reason: combined };
        }

        const lower = `${combined} ${parsed.raw}`.toLowerCase();
        if (
            lower.includes('failed to request quick tunnel') ||
            lower.includes('429 too many requests') ||
            lower.includes('failed to unmarshal quick tunnel') ||
            lower.includes('error unmarshaling quicktunnel response')
        ) {
            return { kind: 'fatal', reason: combined || parsed.raw };
        }

        return { kind: 'ignore', reason: null };
    }

    function sleep(ms) {
        return new Promise((resolve) => {
            let entry;
            const t = setTimeout(() => {
                activeSleeps.delete(entry);
                resolve();
            }, ms);
            entry = () => {
                clearTimeout(t);
                activeSleeps.delete(entry);
                resolve();
            };
            activeSleeps.add(entry);
        });
    }

    function cancelPendingSleeps() {
        for (const cancel of Array.from(activeSleeps)) {
            cancel();
        }
    }

    async function waitForInternet() {
        let isOnline = false;
        try {
            await dns.resolve('trycloudflare.com');
            isOnline = true;
        } catch {
            isOnline = false;
        }

        if (!isOnline) {
            setState({ status: 'waiting-network', lastError: 'DNS resolution for trycloudflare.com failed' });
            emitEvent('network_down', { error: state.lastError });
            if (args.verbose === true) {
                console.log('[cloudflared-js] Internet is down. Waiting for connection...');
            }
        }

        while (!isOnline && !manuallyStopped) {
            await sleep(Math.max(Number(args.delay) || 8000, 2000));
            if (manuallyStopped) return false;
            try {
                await dns.resolve('trycloudflare.com');
                isOnline = true;
            } catch {
                isOnline = false;
            }
        }

        if (isOnline && state.status === 'waiting-network') {
            emitEvent('network_restored');
            if (args.verbose === true) {
                console.log('[cloudflared-js] Internet connection verified.');
            }
        }
        return !manuallyStopped;
    }

    function spawnAndWaitForUrl() {
        return new Promise((resolve, reject) => {
            if (manuallyStopped) {
                reject(new Error('Tunnel stopped before start'));
                return;
            }

            const CLOUDFLARED_BIN = args.cloudflaredPath || 'cloudflared';
            const CLOUD_ARGS = [
                'tunnel',
                '--url', `http://localhost:${args.port}`,
                '--no-autoupdate',
                '--output', 'json',
            ];
            if (args.protocol && args.protocol !== 'auto') {
                CLOUD_ARGS.push('--protocol', String(args.protocol));
            }

            let settled = false;
            let urlFound = false;
            let lineCount = 0;
            let lastErrorText = '';
            const maxStartupLines = Number.isFinite(args.startupMaxLines) ? Math.max(20, args.startupMaxLines) : 80;

            const proc = spawn(CLOUDFLARED_BIN, CLOUD_ARGS, {
                stdio: ['ignore', 'pipe', 'pipe'],
                detached: process.platform !== 'win32',
            });
            child = proc;

            if (proc.pid && args.verbose === true) {
                console.log(`[cloudflared-js] Spawned ${CLOUDFLARED_BIN} (pid=${proc.pid})`);
            }

            const rlOut = createInterface({ input: proc.stdout });
            const rlErr = createInterface({ input: proc.stderr });
            activeRlOut = rlOut;
            activeRlErr = rlErr;

            const closeOwnReadlines = () => {
                try { rlOut.close(); } catch {}
                try { rlErr.close(); } catch {}
                if (activeRlOut === rlOut) activeRlOut = null;
                if (activeRlErr === rlErr) activeRlErr = null;
            };

            const startupTimeoutMs = Number.isFinite(args.startupTimeoutMs) ? args.startupTimeoutMs : 30000;
            const localStartupTimer = setTimeout(() => {
                if (!urlFound && !settled) {
                    const msg = lastErrorText
                        ? `Cloudflared failed to start within ${startupTimeoutMs}ms: ${lastErrorText}`
                        : `Cloudflared failed to produce a trycloudflare.com URL within ${startupTimeoutMs}ms`;
                    failStartup(new Error(msg));
                }
            }, startupTimeoutMs);
            startupTimer = localStartupTimer;

            const clearOwnStartupTimer = () => {
                clearTimeout(localStartupTimer);
                if (startupTimer === localStartupTimer) startupTimer = null;
            };

            const failStartup = (err) => {
                if (settled) return;
                settled = true;
                clearOwnStartupTimer();
                if (child === proc) {
                    terminateChildProcess();
                } else {
                    closeOwnReadlines();
                    try { proc.kill('SIGTERM'); } catch {}
                }
                reject(err);
            };

            proc.on('error', (err) => {
                if (args.verbose === true) console.error('[cloudflared-js] child process error:', err);
                if (!urlFound) {
                    failStartup(err);
                } else if (child === proc && args.autoFaultDetectionAndUpdate && !manuallyStopped) {
                    triggerRecovery(`Child process error: ${err.message}`);
                }
            });

            // Use 'close' rather than 'exit' so all buffered stdout/stderr lines finish
            // emitting through readline before we inspect lastErrorText or trigger recovery.
            proc.on('close', (code, signal) => {
                if (args.verbose === true) {
                    console.log(`[cloudflared-js] child closed with code=${code} signal=${signal}`);
                }
                const wasCurrentChild = (child === proc);
                if (wasCurrentChild) {
                    child = null;
                }
                closeOwnReadlines();
                clearOwnStartupTimer();

                if (!urlFound) {
                    const detail = lastErrorText ? ` (${lastErrorText})` : '';
                    failStartup(new Error(`Cloudflared process exited prematurely with code ${code} signal ${signal}${detail}`));
                } else if (wasCurrentChild && args.autoFaultDetectionAndUpdate && !manuallyStopped) {
                    triggerRecovery(`Cloudflared exited unexpectedly (code=${code}, signal=${signal})`);
                }
            });

            const handleLine = (line) => {
                if (child !== proc) return;
                if (!line || !line.trim()) return;

                if (args.verbose === true) {
                    fs.appendFile(`./cloudflaredjs.${args.port}.logs.txt`, line + '\n', (err) => {
                        if (err) {
                            console.error('[cloudflared-js] Error appending to file:', err);
                        }
                    });
                }

                const parsed = parseLine(line);
                if (parsed.protocol) {
                    setState({ protocol: parsed.protocol });
                } else if (parsed.suggestedProtocol) {
                    setState({ protocol: parsed.suggestedProtocol });
                }

                const metricsMatch = parsed.message.match(/Starting metrics server on ([^\s/]+)\/metrics/);
                if (metricsMatch) {
                    metricsBaseUrl = `http://${normalizeMetricsHost(metricsMatch[1])}`;
                }
                if (parsed.message === 'Registered tunnel connection') {
                    hasRegisteredConnection = true;
                    markTunnelHealthy();
                }

                const classification = classifyLog(parsed);
                if (classification.reason) {
                    lastErrorText = classification.reason;
                }

                if (!urlFound) {
                    const combined = `${parsed.message} ${parsed.raw}`;
                    const match = combined.match(TRYCLOUDFLARE_URL_RE);
                    if (match) {
                        const detectedUrl = match[0].trim();
                        urlFound = true;
                        settled = true;
                        clearOwnStartupTimer();
                        if (currentUrl && currentUrl !== detectedUrl) {
                            previousUrl = currentUrl;
                        }
                        currentUrl = detectedUrl;
                        urlFoundAt = Date.now();
                        lastPublicCheckAt = urlFoundAt;
                        consecutiveReadyFailures = 0;
                        consecutiveFetchFailures = 0;
                        clearTransientTimer();

                        setState({
                            status: 'running',
                            url: currentUrl,
                            previousUrl,
                            lastError: null,
                        });

                        if (args.verbose === true) {
                            console.log(`[cloudflared-js] Detected trycloudflare URL: ${detectedUrl}`);
                        }

                        registerProcessCleanup();
                        resolve(detectedUrl);
                        return;
                    }

                    if (classification.kind === 'fatal') {
                        failStartup(new Error(`Cloudflared startup error: ${classification.reason}`));
                        return;
                    }

                    lineCount++;
                    if (lineCount > maxStartupLines) {
                        if (args.verbose === true) {
                            console.debug(`[cloudflared-js] No URL till line ${lineCount}. Terminating process.`);
                        }
                        failStartup(new Error(`Cloudflared failed to start. No URL found after ${lineCount} lines of output.`));
                    }
                    return;
                }

                // Runtime error monitoring after URL has been established
                if (!args.autoFaultDetectionAndUpdate || manuallyStopped) return;

                if (classification.kind === 'healthy') {
                    clearTransientTimer();
                    return;
                }

                if (classification.kind === 'fatal') {
                    if (args.verbose === true) {
                        console.log(`[cloudflared-js] Detected fatal tunnel failure: ${classification.reason}`);
                    }
                    triggerRecovery(classification.reason);
                    return;
                }

                if (classification.kind === 'transient') {
                    transientErrorCount++;
                    if (args.verbose === true) {
                        console.log(`[cloudflared-js] Transient tunnel error (${transientErrorCount}): ${classification.reason}`);
                    }
                    // Give cloudflared 15s (e.g., to switch QUIC -> http2 fallback) unless it keeps failing >= 5 times
                    if (transientErrorCount >= 5) {
                        triggerRecovery(`Repeated tunnel connectivity errors: ${classification.reason}`);
                    } else if (!transientTimer) {
                        transientTimer = setTimeout(() => {
                            transientTimer = null;
                            if (!manuallyStopped && !recovering && transientErrorCount > 0) {
                                triggerRecovery(`Unresolved connectivity error: ${classification.reason}`);
                            }
                        }, 15000);
                        if (typeof transientTimer.unref === 'function') transientTimer.unref();
                    }
                }
            };

            rlOut.on('line', handleLine);
            rlErr.on('line', handleLine);
        });
    }

    async function runPublicEdgeProbe(probeUrl, checkGen, readyHealthy) {
        if (manuallyStopped || recovering || checkGen !== tunnelGeneration || currentUrl !== probeUrl) {
            return;
        }

        lastPublicCheckAt = Date.now();
        try {
            if (args.verbose === true) {
                console.log(`[cloudflared-js] Edge-case check -> ${probeUrl}`);
            }

            const res = await fetch(probeUrl, {
                method: 'HEAD',
                signal: AbortSignal.timeout(10000),
            });

            if (manuallyStopped || recovering || checkGen !== tunnelGeneration || currentUrl !== probeUrl) {
                return;
            }

            if (args.verbose === true) {
                console.log(`[cloudflared-js] Edge-case fetch status: ${res.status}`);
            }

            if (res.status === 530) {
                triggerRecovery(`Cloudflare edge returned HTTP ${res.status} (Error 1033)`);
                return;
            }

            if (res.status === 502 || res.status === 503) {
                const originUp = await isLocalPortOpen(args.port);
                if (manuallyStopped || recovering || checkGen !== tunnelGeneration || currentUrl !== probeUrl) {
                    return;
                }
                if (originUp) {
                    triggerRecovery(`Gateway error HTTP ${res.status} while localhost:${args.port} is open`);
                    return;
                }
                if (args.verbose === true) {
                    console.log(`[cloudflared-js] HTTP ${res.status} because localhost:${args.port} is not listening; tunnel process remains healthy.`);
                }
            }

            consecutiveFetchFailures = 0;
            markTunnelHealthy();
        } catch (err) {
            if (manuallyStopped || recovering || checkGen !== tunnelGeneration || currentUrl !== probeUrl) {
                return;
            }
            consecutiveFetchFailures++;
            const maxFailures = readyHealthy ? 3 : 1;
            if (args.verbose === true) {
                console.error(`[cloudflared-js] Edge-case fetch error (${consecutiveFetchFailures}/${maxFailures}):`, err.message);
            }
            if (consecutiveFetchFailures >= maxFailures) {
                triggerRecovery(`Edge-case health check failed: ${err.message}`);
            }
        }
    }

    function startHealthCheckLoop() {
        stopHealthCheck();
        if (!args.autoFaultDetectionAndUpdate || manuallyStopped) return;

        const intervalMs = Math.max(Number(args.delay) || 8000, 1000);
        const publicCheckIntervalMs = Number.isFinite(args.publicCheckIntervalMs)
            ? Math.max(0, args.publicCheckIntervalMs)
            : 60000;

        if (args.verbose === true) {
            console.log(`[cloudflared-js] Scheduling local /ready check every ${intervalMs}ms (public fallback every ${publicCheckIntervalMs}ms)`);
        }

        const scheduleNext = () => {
            if (manuallyStopped || recovering) return;
            retryInterval = setTimeout(runCheck, intervalMs);
            if (typeof retryInterval.unref === 'function') {
                retryInterval.unref();
            }
        };

        const runCheck = async () => {
            retryInterval = null;
            if (manuallyStopped || recovering || !currentUrl) return;

            const checkGen = tunnelGeneration;
            const probeUrl = currentUrl;
            const pastStartupGrace = hasRegisteredConnection || (Date.now() - urlFoundAt >= 12000);
            if (Date.now() - urlFoundAt >= 15000) {
                markTunnelHealthy();
            }

            let readyHealthy = false;
            let shouldProbePublic = false;

            if (metricsBaseUrl && pastStartupGrace) {
                try {
                    const readyRes = await fetch(`${metricsBaseUrl}/ready`, {
                        signal: AbortSignal.timeout(3000),
                    });
                    if (manuallyStopped || recovering || checkGen !== tunnelGeneration) return;

                    let readyCount = null;
                    try {
                        const readyJson = await readyRes.json();
                        if (readyJson && typeof readyJson.readyConnections === 'number') {
                            readyCount = readyJson.readyConnections;
                        }
                    } catch {}

                    const isReadyOk = readyRes.status === 200 && (readyCount === null || readyCount > 0);
                    if (isReadyOk) {
                        readyHealthy = true;
                        consecutiveReadyFailures = 0;
                        markTunnelHealthy();
                    } else {
                        consecutiveReadyFailures++;
                        if (args.verbose === true) {
                            console.warn(`[cloudflared-js] Local /ready check unhealthy (status=${readyRes.status}, readyConnections=${readyCount}, ${consecutiveReadyFailures}/2)`);
                        }
                        if (consecutiveReadyFailures >= 2) {
                            shouldProbePublic = true;
                        }
                    }
                } catch (err) {
                    if (manuallyStopped || recovering || checkGen !== tunnelGeneration) return;
                    consecutiveReadyFailures++;
                    if (args.verbose === true) {
                        console.warn(`[cloudflared-js] Local /ready check failed (${consecutiveReadyFailures}/2): ${err.message}`);
                    }
                    if (consecutiveReadyFailures >= 2) {
                        shouldProbePublic = true;
                    }
                }
            } else if (!metricsBaseUrl && pastStartupGrace) {
                shouldProbePublic = publicCheckIntervalMs > 0 && (Date.now() - lastPublicCheckAt >= publicCheckIntervalMs);
            }

            if (
                !shouldProbePublic &&
                pastStartupGrace &&
                publicCheckIntervalMs > 0 &&
                (Date.now() - lastPublicCheckAt >= publicCheckIntervalMs)
            ) {
                shouldProbePublic = true;
            }

            if (shouldProbePublic) {
                await runPublicEdgeProbe(probeUrl, checkGen, readyHealthy);
            }

            scheduleNext();
        };

        scheduleNext();
    }

    async function triggerRecovery(reason) {
        if (manuallyStopped || recovering) return;
        recovering = true;
        const recoveryGen = ++tunnelGeneration;
        stopHealthCheck();
        clearTransientTimer();

        if (currentUrl) {
            previousUrl = currentUrl;
        }
        currentUrl = null;
        metricsBaseUrl = null;
        hasRegisteredConnection = false;
        tunnelProvenHealthy = false;

        setState({ status: 'reconnecting', url: null, previousUrl, lastError: reason });
        emitEvent('error', { error: reason });

        if (args.verbose === true) {
            console.log(`[cloudflared-js] Starting recovery due to: ${reason}`);
        }

        terminateChildProcess();

        let lastRestartError = reason;
        const maxRetries = Math.max(0, Number.isFinite(Number(args.afterFaultRetries)) ? Number(args.afterFaultRetries) : 10);

        while (!manuallyStopped && recoveryGen === tunnelGeneration) {
            const online = await waitForInternet();
            if (!online || manuallyStopped || recoveryGen !== tunnelGeneration) {
                recovering = false;
                return;
            }

            if (globalFaultRetries >= maxRetries) {
                setState({ status: 'failed', lastError: lastRestartError });
                emitEvent('fault', { error: lastRestartError, retries: globalFaultRetries });
                if (args.verbose === true) {
                    console.log('[cloudflared-js] Calling faultCallback due to exceeded retries');
                }
                recovering = false;
                if (typeof args.faultCallback === 'function') {
                    args.faultCallback({ message: lastRestartError, retries: globalFaultRetries });
                }
                return;
            }

            globalFaultRetries++;
            const baseWaitMs = Math.max(Number(args.delay) || 8000, 1000);
            const rateLimited = isRateLimitMessage(lastRestartError);
            const backoffExponent = rateLimited
                ? Math.min(globalFaultRetries, 4)
                : Math.min(Math.max(0, globalFaultRetries - 1), 3);
            const waitMs = Math.min(baseWaitMs * Math.pow(2, backoffExponent), 60000);

            if (args.verbose === true) {
                console.log(`[cloudflared-js] Scheduling restart in ${waitMs}ms. Retry ${globalFaultRetries}/${maxRetries}`);
            }
            await sleep(waitMs);
            if (manuallyStopped || recoveryGen !== tunnelGeneration) {
                recovering = false;
                return;
            }

            try {
                const newLink = await spawnAndWaitForUrl();
                if (manuallyStopped || recoveryGen !== tunnelGeneration) {
                    if (manuallyStopped) terminateChildProcess();
                    recovering = false;
                    return;
                }
                recovering = false;
                setState({ restartCount: state.restartCount + 1 });
                emitEvent('url_updated', { url: newLink });
                if (typeof args.successCallback === 'function') {
                    args.successCallback(newLink);
                }
                startHealthCheckLoop();
                return;
            } catch (err) {
                lastRestartError = err.message;
                setState({ lastError: err.message });
                emitEvent('error', { error: err.message });
                if (args.verbose === true) {
                    console.error('[cloudflared-js] Error restarting tunnel:', err.message);
                }
            }
        }

        recovering = false;
    }

    /**
     * Starts the cloudflared tunnel.
     *
     * @param {object} options
     * @param {number} options.port
     * @param {boolean} [options.verbose=false]
     * @param {boolean} [options.autoFaultDetectionAndUpdate=false]
     * @param {function(string): void} [options.successCallback=()=>{}]
     * @param {number} [options.delay=8000]
     * @param {number} [options.afterFaultRetries=10]
     * @param {function(object=): void} [options.faultCallback]
     * @param {function(object): void} [options.onEvent]
     * @param {number} [options.startupTimeoutMs=30000]
     * @param {number} [options.startupMaxLines=80]
     * @param {number} [options.startupRetries] - Retries on transient/429 startup failures (default: up to 3 when autoFaultDetectionAndUpdate=true, else 0)
     * @param {number} [options.publicCheckIntervalMs=60000]
     * @param {string} [options.cloudflaredPath='cloudflared']
     * @param {'auto' | 'quic' | 'http2'} [options.protocol]
     * @returns {Promise<string>}
     */
    async function startCloudflared({
        port,
        verbose = false,
        autoFaultDetectionAndUpdate = false,
        successCallback = () => { },
        delay = 8000,
        afterFaultRetries = 10,
        faultCallback,
        onEvent,
        startupTimeoutMs = 30000,
        startupMaxLines = 80,
        startupRetries,
        publicCheckIntervalMs = 60000,
        cloudflaredPath = 'cloudflared',
        protocol,
    }) {
        const numericPort = Number(port);
        if (!Number.isInteger(numericPort) || numericPort <= 0 || numericPort > 65535) {
            throw new Error(`Invalid port: ${port}`);
        }

        if (autoFaultDetectionAndUpdate && (typeof successCallback !== 'function' || typeof faultCallback !== 'function')) {
            throw new Error('To automatically update the dynamic tunnel link on disconnect set autoFaultDetectionAndUpdate=true and callback function to update the dynamic url');
        }

        // Clean up any prior running tunnel on this instance before starting anew
        stopHealthCheck();
        cancelPendingSleeps();
        terminateChildProcess();

        const startGen = ++tunnelGeneration;
        manuallyStopped = false;
        recovering = false;
        globalFaultRetries = 0;
        consecutiveReadyFailures = 0;
        consecutiveFetchFailures = 0;
        currentUrl = null;
        previousUrl = null;
        metricsBaseUrl = null;
        hasRegisteredConnection = false;
        tunnelProvenHealthy = false;
        lastPublicCheckAt = 0;

        const maxStartupRetries = Number.isFinite(Number(startupRetries))
            ? Math.max(0, Number(startupRetries))
            : (autoFaultDetectionAndUpdate ? Math.min(3, Math.max(0, Number(afterFaultRetries) || 0)) : 0);

        args.port = numericPort;
        args.verbose = verbose;
        args.autoFaultDetectionAndUpdate = autoFaultDetectionAndUpdate;
        args.successCallback = successCallback;
        args.faultCallback = faultCallback;
        args.onEvent = onEvent;
        args.delay = delay;
        args.afterFaultRetries = afterFaultRetries;
        args.startupTimeoutMs = startupTimeoutMs;
        args.startupMaxLines = startupMaxLines;
        args.startupRetries = maxStartupRetries;
        args.publicCheckIntervalMs = publicCheckIntervalMs;
        args.cloudflaredPath = cloudflaredPath;
        args.protocol = protocol;

        setState({
            status: 'starting',
            port: numericPort,
            url: null,
            previousUrl: null,
            protocol: null,
            lastError: null,
            restartCount: 0,
        });

        for (let attempt = 0; ; attempt++) {
            if (manuallyStopped || startGen !== tunnelGeneration) {
                throw new Error('Tunnel start superseded or stopped');
            }
            try {
                const url = await spawnAndWaitForUrl();
                if (manuallyStopped || startGen !== tunnelGeneration) {
                    if (manuallyStopped) terminateChildProcess();
                    throw new Error('Tunnel start superseded or stopped');
                }
                emitEvent('started', { url });
                if (autoFaultDetectionAndUpdate && !manuallyStopped) {
                    startHealthCheckLoop();
                }
                return url;
            } catch (err) {
                if (startGen !== tunnelGeneration) {
                    throw err;
                }
                const canRetry = !manuallyStopped && attempt < maxStartupRetries && isRetryableStartupError(err.message);
                setState({ lastError: err.message });
                emitEvent('error', { error: err.message, startupAttempt: attempt + 1 });

                if (!canRetry) {
                    if (!manuallyStopped) {
                        setState({ status: 'failed', lastError: err.message });
                    }
                    throw err;
                }

                const online = await waitForInternet();
                if (!online || manuallyStopped || startGen !== tunnelGeneration) {
                    if (!manuallyStopped && startGen === tunnelGeneration) {
                        setState({ status: 'failed', lastError: err.message });
                    }
                    throw err;
                }

                const baseWaitMs = Math.max(2000, Math.min(Number(delay) || 8000, 8000));
                const waitMs = Math.min(baseWaitMs * Math.pow(2, attempt), 30000);
                if (verbose === true) {
                    console.warn(`[cloudflared-js] Startup attempt ${attempt + 1} failed (${err.message}); retrying in ${waitMs}ms...`);
                }
                await sleep(waitMs);
                if (manuallyStopped || startGen !== tunnelGeneration) {
                    throw err;
                }
            }
        }
    }

    /**
     * Kills the spawned cloudflared child process and stops health checks.
     */
    function killChild() {
        if (args.verbose === true) {
            console.log('[cloudflared-js] killChild() invoked');
        }
        const wasStopped = state.status === 'stopped' && !child;
        tunnelGeneration++;
        manuallyStopped = true;
        recovering = false;
        currentUrl = null;
        metricsBaseUrl = null;
        hasRegisteredConnection = false;
        tunnelProvenHealthy = false;
        stopHealthCheck();
        cancelPendingSleeps();
        terminateChildProcess();
        unregisterProcessCleanup();
        if (!wasStopped) {
            setState({ status: 'stopped' });
            emitEvent('stopped');
        }
    }

    /**
     * Returns a structured JSON-serializable snapshot of the tunnel's current state.
     */
    function getStatus() {
        return { ...state };
    }

    return { startCloudflared, killChild, getStatus };
}
