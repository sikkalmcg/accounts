import {
  DSC_BRIDGE_CONFIG,
  getDscBridgeAccessMessage,
  getDscBridgeOfflineMessage,
  getDscBridgeUnreachableMessage,
  type DscBridgeKind,
} from './dsc-bridge-config';

interface DscErrorPayload {
  error?: unknown;
  code?: unknown;
}

export class DscRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'DscRequestError';
  }
}

function resolveUrl(input: string): string {
  if (/^https?:\/\//i.test(input)) return input;
  if (typeof window === 'undefined') {
    throw new DscRequestError('DSC requests must be initiated by the browser.');
  }
  return new URL(input, window.location.origin).toString();
}

async function localNetworkPermissionState(): Promise<PermissionState | null> {
  if (typeof navigator === 'undefined' || !navigator.permissions) return null;
  try {
    const descriptor: PermissionDescriptor = {
      name: 'local-network-access' as PermissionName,
    };
    const permission = await navigator.permissions.query(descriptor);
    return permission.state;
  } catch {
    return null;
  }
}

function getBridgeKind(url: URL): DscBridgeKind {
  return url.port === new URL(DSC_BRIDGE_CONFIG.signingBaseUrl).port
    ? 'signing'
    : 'certificate';
}

export async function fetchDscJson<T>(input: string, init: RequestInit = {}): Promise<T> {
  const url = resolveUrl(input);
  const target = new URL(url);
  const isAppRequest = typeof window !== 'undefined' && target.origin === window.location.origin;
  const isBridgeRequest = target.port === '17843' || target.port === '17844';
  const timeoutMs = isBridgeRequest ? 8000 : 20000;
  const timeoutController = new AbortController();
  const upstreamSignal = init.signal;
  const abortFromUpstream = () => timeoutController.abort(upstreamSignal?.reason);
  if (upstreamSignal) {
    if (upstreamSignal.aborted) timeoutController.abort(upstreamSignal.reason);
    else upstreamSignal.addEventListener('abort', abortFromUpstream, { once: true });
  }
  const timeoutId = typeof window === 'undefined'
    ? undefined
    : window.setTimeout(() => timeoutController.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      cache: 'no-store',
      ...init,
      signal: timeoutController.signal,
    });
  } catch (error) {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    if (upstreamSignal?.aborted) throw error;
    if (timeoutController.signal.aborted) {
      throw isBridgeRequest
        ? new DscRequestError(
            `${getBridgeKind(target) === 'signing' ? 'Signing' : 'Certificate'} bridge (port ${target.port}) timed out. Check that the bridge is running and the browser did not block local network access.`
          )
        : new DscRequestError(`Sikka server API timed out at ${target.pathname}.`);
    }
    if (isAppRequest) {
      throw new DscRequestError(
        `Sikka server API is unreachable at ${target.pathname}. Check that the application server is running, then retry.`
      );
    }

    const kind = getBridgeKind(target);
    const permissionState = await localNetworkPermissionState();
    const message = permissionState === 'denied'
      ? getDscBridgeAccessMessage(kind)
      : permissionState === 'granted'
        ? getDscBridgeOfflineMessage(kind)
        : getDscBridgeUnreachableMessage(kind);
    throw new DscRequestError(message);
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    upstreamSignal?.removeEventListener('abort', abortFromUpstream);
  }

  const contentType = response.headers.get('content-type') || '';
  if (!/application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(contentType)) {
    let serverJsonError: string | null = null;
    if (isAppRequest) {
      try {
        const responseText = await response.text();
        const parsed = JSON.parse(responseText) as DscErrorPayload;
        if (typeof parsed.error === 'string') serverJsonError = parsed.error;
      } catch {
        // Keep the URL/status message below instead of exposing HTML or raw fetch errors.
      }
    }
    const message = isAppRequest
      ? `Server error (status ${response.status}) on ${target.pathname}${serverJsonError ? `: ${serverJsonError}` : '. The server did not return a JSON error response.'}`
      : `DSC bridge (port ${target.port}) returned a non-JSON response (status ${response.status}). Run or update Sikka DSC Bridge and verify that the bridge is the latest version.`;
    throw new DscRequestError(message, response.status);
  }

  let data: T & DscErrorPayload;
  try {
    data = await response.json() as T & DscErrorPayload;
  } catch {
    throw new DscRequestError(
      `The ${typeof window !== 'undefined' && target.origin === window.location.origin ? 'Sikka server API' : `DSC bridge on port ${target.port}`} returned invalid JSON (HTTP ${response.status}).`,
      response.status
    );
  }

  if (!response.ok) {
    const detail = typeof data.error === 'string'
      ? data.error
      : `Request failed with HTTP ${response.status}.`;
    throw new DscRequestError(detail, response.status, typeof data.code === 'string' ? data.code : undefined);
  }

  return data;
}
