export const DSC_BRIDGE_CONFIG = {
  certificateBaseUrl: 'http://127.0.0.1:17843',
  signingBaseUrl: 'http://127.0.0.1:17844',
} as const;

export const DSC_ALLOWED_ORIGINS = [
  'https://accounts.sikkaind.com',
  'http://localhost:9002',
  'http://127.0.0.1:9002',
] as const;

export type DscBridgeKind = 'certificate' | 'signing';

export function getDscBridgeOfflineMessage(kind: DscBridgeKind): string {
  if (kind === 'signing') {
    return 'Signing bridge (port 17844) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.';
  }
  return 'Certificate bridge (port 17843) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.';
}

export function getDscBridgeAccessMessage(kind: DscBridgeKind): string {
  const origin = typeof window === 'undefined' ? 'this site' : window.location.origin;
  const port = kind === 'signing' ? 17844 : 17843;
  return `The browser blocked access to the DSC bridge on port ${port}. In Chrome or Edge, click Allow on the local network access prompt for ${origin}, then click Check bridge.`;
}

export function getDscBridgeUnreachableMessage(kind: DscBridgeKind): string {
  const origin = typeof window === 'undefined' ? 'this site' : window.location.origin;
  const port = kind === 'signing' ? 17844 : 17843;
  return `The DSC bridge on port ${port} is unreachable. It may not be running, or the browser may be blocking local network access. Start Sikka DSC Bridge; if Chrome or Edge prompts, click Allow for ${origin}, then click Check bridge.`;
}
