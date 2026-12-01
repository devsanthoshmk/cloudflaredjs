/**
 * Type definitions for cloudflaredjs/vite.
 */

import type { TunnelEvent, TunnelProtocol } from './index.js';

export interface TunnelUrlInfo {
  url: string;
  key?: string;
  proxyUrl?: string;
  pagesUrl?: string;
}

export interface CloudflaredViteOptions {
  /** Enable or disable the plugin. Defaults to `true`. */
  enabled?: boolean;
  /** Publish to the default stable Cloudflare Worker & Pages URLs. Defaults to `false`. */
  stable?: boolean;
  /**
   * Publish tunnel URL to a Cloudflare Worker (`true` or `'default'` uses `DEFAULT_PUBLISH_URL`,
   * or pass an explicit Worker base URL). Defaults to `false`.
   */
  publish?: boolean | string;
  /** Stable tunnel key (`[a-zA-Z0-9_-]{1,64}`). Auto-derived from project directory + port when omitted. */
  key?: string;
  /** Bearer token for authenticated Worker writes. Falls back to `process.env.CFJS_API_TOKEN`. */
  token?: string;
  /** Base URL for the Cloudflare Pages viewer. Defaults to `'https://cfdjs.pages.dev'`. */
  pagesUrl?: string;
  /** Automatically add `.trycloudflare.com` (and publish host) to `server.allowedHosts` (and `preview.allowedHosts` when `preview: true`). Defaults to `true`. */
  configureAllowedHosts?: boolean;
  /** Automatically set `server.hmr.clientPort = 443` when unset. Defaults to `true`. */
  configureHmr?: boolean;
  /** Also attach the tunnel to `vite preview` via `configurePreviewServer`. Defaults to `false`. */
  preview?: boolean;
  /** Enable verbose logging and local log file output. */
  verbose?: boolean;
  /** Base interval/backoff delay in milliseconds. */
  delay?: number;
  /** Maximum recovery retries after runtime faults. */
  afterFaultRetries?: number;
  /** Maximum time in milliseconds to wait for initial tunnel URL. */
  startupTimeoutMs?: number;
  /** Maximum startup output lines before aborting if no URL appears. */
  startupMaxLines?: number;
  /** Retries on transient/429 startup failures. */
  startupRetries?: number;
  /** Interval in milliseconds for public edge fallback probes (`0` disables). */
  publicCheckIntervalMs?: number;
  /** Path or binary name for `cloudflared`. Defaults to `'cloudflared'`. */
  cloudflaredPath?: string;
  /** Tunnel transport protocol (`'auto'`, `'quic'`, or `'http2'`). */
  protocol?: TunnelProtocol;
  /** Called whenever a tunnel URL is established or rotated (after publishing, if enabled). */
  onUrl?: (info: TunnelUrlInfo) => void;
  /** Called when tunnel startup, runtime recovery, or publishing encounters an error. */
  onError?: (err: unknown) => void;
  /** Structured lifecycle event listener forwarded to `startCloudflared`. */
  onEvent?: (event: TunnelEvent) => void;
}

export interface ViteHmrOptions {
  clientPort?: number;
  [key: string]: unknown;
}

export interface ViteServerConfig {
  allowedHosts?: string[] | true;
  hmr?: boolean | ViteHmrOptions;
  [key: string]: unknown;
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

export interface ViteLogger {
  info(msg: string, options?: { timestamp?: boolean }): void;
  error(msg: string, options?: { timestamp?: boolean }): void;
  [key: string]: unknown;
}

export interface ViteHttpServerAddress {
  port: number;
  [key: string]: unknown;
}

export interface ViteHttpServer {
  listening?: boolean;
  address(): ViteHttpServerAddress | string | null;
  once(event: 'listening' | 'close', listener: () => void): unknown;
}

export interface ViteDevServer {
  httpServer: ViteHttpServer | null;
  config: {
    root?: string;
    logger?: ViteLogger;
    [key: string]: unknown;
  };
  close?: () => Promise<void> | void;
  [key: string]: unknown;
}

export interface CloudflaredVitePlugin {
  name: 'cloudflaredjs';
  apply: 'serve';
  config?(userConfig: ViteUserConfig): ViteUserConfig | void;
  configureServer?(server: ViteDevServer): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configurePreviewServer?: (server: any) => void | Promise<void>;
}

export function cloudflaredTunnel(options?: CloudflaredViteOptions): CloudflaredVitePlugin;
export default cloudflaredTunnel;
