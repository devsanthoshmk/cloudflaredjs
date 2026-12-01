/**
 * Type definitions for cloudflaredjs.
 */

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
  /** Local port to expose through the quick tunnel (1-65535). */
  port: number;
  /** Enable verbose logging and local log file output. Defaults to `false`. */
  verbose?: boolean;
  /** Enable runtime health monitoring and automatic URL rotation. Defaults to `false`. */
  autoFaultDetectionAndUpdate?: boolean;
  /** Called with the new public URL when the tunnel rotates after a fault. */
  successCallback?: (url: string) => void;
  /** Called when recovery exceeds `afterFaultRetries`. Required when `autoFaultDetectionAndUpdate` is `true`. */
  faultCallback?: (info: TunnelFaultInfo) => void;
  /** Structured lifecycle event listener. */
  onEvent?: (event: TunnelEvent) => void;
  /** Base interval/backoff delay in milliseconds. Defaults to `8000`. */
  delay?: number;
  /** Maximum recovery retries after runtime faults. Defaults to `10`. */
  afterFaultRetries?: number;
  /** Maximum time in milliseconds to wait for initial tunnel URL. Defaults to `30000`. */
  startupTimeoutMs?: number;
  /** Maximum startup output lines before aborting if no URL appears. Defaults to `80`. */
  startupMaxLines?: number;
  /** Retries on transient/429 startup failures (defaults to up to 3 when autoFaultDetectionAndUpdate=true, else 0). */
  startupRetries?: number;
  /** Interval in milliseconds for public edge fallback probes. Defaults to `60000` (`0` disables). */
  publicCheckIntervalMs?: number;
  /** Path or binary name for `cloudflared`. Defaults to `'cloudflared'`. */
  cloudflaredPath?: string;
  /** Tunnel transport protocol (`'auto'`, `'quic'`, or `'http2'`). */
  protocol?: TunnelProtocol;
}

export interface TunnelInstance {
  startCloudflared(options: StartOptions): Promise<string>;
  killChild(): void;
  getStatus(): TunnelStatus;
}

export function createTunnel(): TunnelInstance;
