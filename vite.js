import { createTunnel } from './main.js';
import {
  DEFAULT_PUBLISH_URL,
  DEFAULT_PAGES_URL,
  normalizePublishUrl,
  validateKey,
  deriveDefaultKey,
  publishTunnelUrl,
} from './lib/publish.js';

function logInfo(server, message) {
  const line = `[cloudflaredjs] ${message}`;
  if (typeof server?.config?.logger?.info === 'function') {
    server.config.logger.info(line, { timestamp: true });
  } else {
    console.log(line);
  }
}

function logError(server, message) {
  const line = `[cloudflaredjs] ${message}`;
  if (typeof server?.config?.logger?.error === 'function') {
    server.config.logger.error(line, { timestamp: true });
  } else {
    console.error(line);
  }
}

export function cloudflaredTunnel(options = {}) {
  if (options.enabled === false) {
    return {
      name: 'cloudflaredjs',
      apply: 'serve',
    };
  }

  const wantsPublish = Boolean(
    options.stable ||
      (options.publish !== undefined && options.publish !== false) ||
      options.key !== undefined
  );

  let publishBase = null;
  if (wantsPublish) {
    if (options.publish === true || typeof options.publish === 'string') {
      publishBase = normalizePublishUrl(options.publish, { flagName: 'publish' });
    } else {
      publishBase = DEFAULT_PUBLISH_URL;
    }
  }

  const explicitKey =
    options.key !== undefined ? validateKey(options.key, { flagName: 'key' }) : undefined;

  const pagesBase =
    options.pagesUrl !== undefined
      ? normalizePublishUrl(options.pagesUrl, {
          flagName: 'pagesUrl',
          defaultUrl: DEFAULT_PAGES_URL,
        })
      : DEFAULT_PAGES_URL;

  const token = options.token ?? process.env.CFJS_API_TOKEN;
  const configureAllowedHosts = options.configureAllowedHosts !== false;
  const configureHmr = options.configureHmr !== false;
  const enablePreview = options.preview === true;

  const mergeAllowedHosts = (existingAllowedHosts) => {
    if (existingAllowedHosts === true) return undefined;
    const existing = Array.isArray(existingAllowedHosts)
      ? existingAllowedHosts
      : [];
    const additions = ['.trycloudflare.com'];
    if (publishBase) {
      additions.push(new URL(publishBase).hostname);
    }
    const merged = [];
    for (const host of [...existing, ...additions]) {
      if (host && !merged.includes(host)) {
        merged.push(host);
      }
    }
    return merged;
  };

  const attachTunnelToServer = (server) => {
    const httpServer = server?.httpServer;
    if (!httpServer) return;

    const tunnel = createTunnel();
    let closed = false;
    let started = false;
    let hookQueue = Promise.resolve();

    const stopTunnel = () => {
      if (closed) return;
      closed = true;
      tunnel.killChild();
    };

    httpServer.once('close', stopTunnel);
    if (typeof server.close === 'function') {
      const origClose = server.close.bind(server);
      server.close = async (...args) => {
        stopTunnel();
        return origClose(...args);
      };
    }

    const handleTunnelUrl = (url, port, key, isRotation) => {
      hookQueue = hookQueue.then(async () => {
        if (closed) return;
        if (wantsPublish && publishBase && key) {
          try {
            const pub = await publishTunnelUrl({
              endpoint: publishBase,
              key,
              url,
              token,
              pagesUrl: pagesBase,
            });
            if (closed) return;
            logInfo(
              server,
              `${isRotation ? 'Tunnel rotated' : 'Tunnel active'}: ${url} -> http://localhost:${port}`
            );
            logInfo(server, `Proxy URL: ${pub.proxyUrl}`);
            logInfo(server, `Pages URL: ${pub.pagesUrl}`);
            options.onUrl?.({
              url,
              key: pub.key,
              proxyUrl: pub.proxyUrl,
              pagesUrl: pub.pagesUrl,
            });
          } catch (err) {
            if (closed) return;
            logInfo(
              server,
              `${isRotation ? 'Tunnel rotated' : 'Tunnel active'}: ${url} -> http://localhost:${port}`
            );
            logError(server, `Publish failed: ${err.message}`);
            options.onError?.(err);
            options.onUrl?.({ url, key });
          }
        } else {
          logInfo(
            server,
            `${isRotation ? 'Tunnel rotated' : 'Tunnel active'}: ${url} -> http://localhost:${port}`
          );
          options.onUrl?.({ url });
        }
      });
      return hookQueue;
    };

    const startForServer = async () => {
      if (started || closed) return;
      started = true;

      const addr = httpServer.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : null;
      if (!port) {
        const err = new Error(
          'Unable to determine Vite HTTP server port for cloudflaredjs.'
        );
        logError(server, err.message);
        options.onError?.(err);
        return;
      }

      const key = wantsPublish
        ? explicitKey ?? deriveDefaultKey(port, server.config?.root || process.cwd())
        : undefined;

      const startOpts = {
        port,
        autoFaultDetectionAndUpdate: true,
        onEvent: options.onEvent,
        successCallback: (newUrl) => {
          if (!closed) {
            void handleTunnelUrl(newUrl, port, key, true);
          }
        },
        faultCallback: (info) => {
          const err = new Error(info?.message || 'Tunnel failed after retries');
          if (!closed) {
            logError(server, err.message);
            options.onError?.(err);
          }
        },
      };

      const passthroughKeys = [
        'verbose',
        'delay',
        'afterFaultRetries',
        'startupTimeoutMs',
        'startupMaxLines',
        'startupRetries',
        'publicCheckIntervalMs',
        'cloudflaredPath',
        'protocol',
      ];
      for (const optKey of passthroughKeys) {
        if (options[optKey] !== undefined) {
          startOpts[optKey] = options[optKey];
        }
      }

      try {
        const initialUrl = await tunnel.startCloudflared(startOpts);
        if (closed) {
          tunnel.killChild();
          return;
        }
        await handleTunnelUrl(initialUrl, port, key, false);
      } catch (err) {
        if (!closed) {
          logError(server, `Failed to start tunnel: ${err.message}`);
          options.onError?.(err);
        }
      }
    };

    if (httpServer.listening) {
      void startForServer();
    } else {
      httpServer.once('listening', () => {
        void startForServer();
      });
    }
  };

  return {
    name: 'cloudflaredjs',
    apply: 'serve',

    config(userConfig = {}) {
      const serverCfg = userConfig?.server ?? {};
      const previewCfg = userConfig?.preview ?? {};
      const serverPatch = {};
      const previewPatch = {};

      if (configureAllowedHosts) {
        const mergedServerHosts = mergeAllowedHosts(serverCfg.allowedHosts);
        if (mergedServerHosts) {
          serverPatch.allowedHosts = mergedServerHosts;
        }
        if (enablePreview) {
          const mergedPreviewHosts = mergeAllowedHosts(previewCfg.allowedHosts);
          if (mergedPreviewHosts) {
            previewPatch.allowedHosts = mergedPreviewHosts;
          }
        }
      }

      if (configureHmr && serverCfg.hmr !== false) {
        const existingHmr =
          typeof serverCfg.hmr === 'object' && serverCfg.hmr !== null
            ? serverCfg.hmr
            : null;
        if (!existingHmr || existingHmr.clientPort === undefined) {
          serverPatch.hmr = existingHmr
            ? { ...existingHmr, clientPort: 443 }
            : { clientPort: 443 };
        }
      }

      const result = {};
      if (Object.keys(serverPatch).length > 0) {
        result.server = serverPatch;
      }
      if (Object.keys(previewPatch).length > 0) {
        result.preview = previewPatch;
      }
      return result;
    },

    configureServer(server) {
      attachTunnelToServer(server);
    },

    configurePreviewServer(server) {
      if (enablePreview) {
        attachTunnelToServer(server);
      }
    },
  };
}

export default cloudflaredTunnel;
