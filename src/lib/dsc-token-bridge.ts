import type { DscAuditLog, DscCertificate, DscSignatureMetadata } from './dsc-types';
import { DSC_BRIDGE_CONFIG, getDscBridgeOfflineMessage } from './dsc-bridge-config';
import { DscRequestError, fetchDscJson } from './dsc-api-client';

const DSC_ENDPOINTS = {
  prepare: '/api/dsc/prepare',
  finalize: '/api/dsc/finalize',
  audit: '/api/dsc/audit',
} as const;
const CLIENT_ID = 'Sikka-Accounts-VF03';
const SELECTED_CERT_KEY = 'vf03_selected_dsc_certificate';

let cachedBridgeSessionId: string | null = null;
const pendingFailureAudits = new Map<string, {
  path: string;
  headers: Record<string, string>;
  body: string;
}>();
let failureAuditRetryTimer: number | undefined;

function scheduleFailureAuditRetry() {
  if (failureAuditRetryTimer !== undefined || typeof window === 'undefined') return;
  failureAuditRetryTimer = window.setTimeout(async () => {
    failureAuditRetryTimer = undefined;
    const queued = Array.from(pendingFailureAudits.entries());
    for (const [key, audit] of queued) {
      try {
        await fetchDscJson(audit.path, {
          method: 'POST',
          headers: audit.headers,
          body: audit.body,
        });
        pendingFailureAudits.delete(key);
      } catch {
        // Keep the original signing failure visible; retain this queue entry for a later retry.
      }
    }
  }, 5000);
}

async function fetchBridgeJsonAt<T>(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
  retryOnUnauthorized = true
): Promise<T> {
  if (!cachedBridgeSessionId) await ensureBridgeHandshake(init.signal || undefined);
  try {
    return await fetchDscJson<T>(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.headers || {}),
        'X-Sikka-Dsc-Client': CLIENT_ID,
        'X-Sikka-Bridge-Session': cachedBridgeSessionId || '',
      },
    });
  } catch (error) {
    if (
      retryOnUnauthorized &&
      error instanceof DscRequestError &&
      error.status === 401
    ) {
      cachedBridgeSessionId = null;
      await ensureBridgeHandshake(init.signal || undefined);
      return fetchBridgeJsonAt(baseUrl, path, init, false);
    }
    throw error;
  }
}

function fetchSigningBridgeJson<T>(
  path: string,
  init: RequestInit = {},
  retryOnUnauthorized = true
): Promise<T> {
  return fetchBridgeJsonAt(
    DSC_BRIDGE_CONFIG.signingBaseUrl,
    path,
    init,
    retryOnUnauthorized
  );
}

async function fetchCertificateBridgeJson<T>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  try {
    return await fetchDscJson<T>(`${DSC_BRIDGE_CONFIG.certificateBaseUrl}${path}`, init);
  } catch (error) {
    if (error instanceof DscRequestError && error.status === 401) {
      return fetchBridgeJsonAt(DSC_BRIDGE_CONFIG.certificateBaseUrl, path, init);
    }
    throw error;
  }
}

interface WindowsStoreCertificate {
  id: string;
  thumbprint: string;
  serialNumber: string;
  holder: string;
  subject: string;
  issuer: string;
  issuerName: string;
  validFrom: string;
  validTo: string;
  daysRemaining: number | null;
  keyUsage: string[];
  hasPrivateKey: boolean;
  selfSigned: boolean;
  status: 'valid' | 'expired' | 'invalid';
  usable: boolean;
  reasons: string[];
  warnings: string[];
}

interface WindowsStoreCertificatesResponse {
  success?: boolean;
  error?: string;
  source?: string;
  scannedAt?: string;
  usableCount?: number;
  hiddenCount?: number;
  certificates?: WindowsStoreCertificate[];
}

export interface DscBridgeDetection {
  bridgeRunning: boolean;
  tokenConnected: boolean;
  certificates: DscCertificate[];
  hiddenCertificates?: DscCertificate[];
  usableCount?: number;
  hiddenCount?: number;
  detectedMiddleware?: string[];
  statusMessage: string;
  source?: 'windows_store' | 'windows_hardware';
  scannedAt?: string;
}

export interface DscConnectionTestResult {
  connected: boolean;
  valid: boolean;
  status: 'Valid' | 'Expired' | 'Invalid' | 'Disconnected' | 'Bridge Offline';
  message: string;
  certificate?: DscCertificate;
}

export interface DscSigningCapability {
  bridgeRunning: boolean;
  certificateBridgeRunning: boolean;
  windowsStore: boolean | null;
  message: string;
  certificateMessage: string;
}

export interface DscSavedPinStatus {
  saved: boolean;
  savedAt: string | null;
}

export async function getSavedDscPinStatus(
  certificateThumbprint: string
): Promise<DscSavedPinStatus> {
  const data = await fetchSigningBridgeJson<Partial<DscSavedPinStatus> & { error?: string }>(
    `/pin/status?thumbprint=${encodeURIComponent(certificateThumbprint)}`
  );
  if (typeof data.saved !== 'boolean') {
    throw new Error(`The signing bridge returned an invalid PIN status from ${DSC_BRIDGE_CONFIG.signingBaseUrl}/pin/status.`);
  }
  return { saved: data.saved, savedAt: typeof data.savedAt === 'string' ? data.savedAt : null };
}

export async function saveDscPin(
  certificateThumbprint: string,
  pin: string
): Promise<DscSavedPinStatus> {
  const trimmedPin = pin.trim();
  if (!trimmedPin) {
    throw new Error('Enter the smart-card PIN before saving it.');
  }
  if (/^[*\u2022\u25CF]+$/.test(trimmedPin)) {
    throw new Error('Type the actual smart-card PIN; a masked placeholder cannot be saved.');
  }

  const data = await fetchSigningBridgeJson<Partial<DscSavedPinStatus> & {
    error?: string;
    code?: string;
  }>('/pin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ certificateId: certificateThumbprint, pin: trimmedPin }),
  });
  if (data.saved !== true) {
    throw new Error(data.error || `The local DSC bridge did not confirm PIN saving (${DSC_BRIDGE_CONFIG.signingBaseUrl}/pin).`);
  }
  return { saved: true, savedAt: typeof data.savedAt === 'string' ? data.savedAt : null };
}

export async function removeDscPin(certificateThumbprint: string): Promise<void> {
  await fetchSigningBridgeJson<{ error?: string }>(
    `/pin?certificateId=${encodeURIComponent(certificateThumbprint)}`,
    { method: 'DELETE' }
  );
}

export async function detectLocalDscSigningCapability(signal?: AbortSignal): Promise<DscSigningCapability> {
  const [certificateHealth, signingHealth] = await Promise.allSettled([
    fetchDscJson<{ success?: boolean; status?: string }>(
      `${DSC_BRIDGE_CONFIG.certificateBaseUrl}/health`,
      { signal }
    ),
    fetchDscJson<{
      success?: boolean;
      status?: string;
      signing?: { windowsStore?: boolean };
    }>(`${DSC_BRIDGE_CONFIG.signingBaseUrl}/health`, { signal }),
  ]);
  if (signal?.aborted) throw signal.reason;

  const certificateBridgeRunning =
    certificateHealth.status === 'fulfilled' &&
    certificateHealth.value.success === true &&
    certificateHealth.value.status === 'online';
  const bridgeRunning =
    signingHealth.status === 'fulfilled' &&
    signingHealth.value.success === true &&
    signingHealth.value.status === 'online';
  const windowsStore = signingHealth.status === 'fulfilled'
    ? signingHealth.value.signing?.windowsStore ?? null
    : null;

  return {
    bridgeRunning,
    certificateBridgeRunning,
    windowsStore,
    message: bridgeRunning
      ? windowsStore === true
        ? 'Signing bridge is online and supports Windows Certificate Store signing.'
        : 'Signing bridge is online but did not confirm Windows Certificate Store signing support.'
      : signingHealth.status === 'rejected'
        ? signingHealth.reason instanceof Error
          ? signingHealth.reason.message
          : getDscBridgeOfflineMessage('signing')
        : getDscBridgeOfflineMessage('signing'),
    certificateMessage: certificateBridgeRunning
      ? 'Certificate bridge is online.'
      : certificateHealth.status === 'rejected'
        ? certificateHealth.reason instanceof Error
          ? certificateHealth.reason.message
          : getDscBridgeOfflineMessage('certificate')
        : getDscBridgeOfflineMessage('certificate'),
  };
}

function getCurrentAppUser(): { username: string; name: string } {
  if (typeof window === 'undefined') return { username: '', name: '' };
  try {
    const parsed = JSON.parse(localStorage.getItem('sikka_user') || '{}');
    return {
      username: parsed.username || parsed.userId || '',
      name: parsed.name || parsed.username || '',
    };
  } catch {
    return { username: '', name: '' };
  }
}

async function ensureBridgeHandshake(signal?: AbortSignal): Promise<{
  sessionId: string;
  detectedMiddleware: string[];
}> {
  const data = await fetchDscJson<{
    success?: boolean;
    status?: string;
    signing?: { windowsStore?: boolean };
    bridgeSessionId?: string;
    detectedMiddleware?: string[];
  }>(`${DSC_BRIDGE_CONFIG.signingBaseUrl}/health`, {
    method: 'GET',
    cache: 'no-store',
    signal,
  });
  if (!data?.success || data.status !== 'online' || data.signing?.windowsStore !== true) {
    throw new Error('Windows Certificate Store signing is not supported by the local bridge.');
  }
  if (!data?.bridgeSessionId) {
    throw new Error('Local Windows DSC Signer Bridge did not provide a session token.');
  }
  cachedBridgeSessionId = data.bridgeSessionId;
  return {
    sessionId: data.bridgeSessionId,
    detectedMiddleware: Array.isArray(data.detectedMiddleware) ? data.detectedMiddleware : [],
  };
}

/**
 * Reads usable Windows Certificate Store entries from the local bridge.
 */
export async function detectLocalDscTokens(options?: {
  signal?: AbortSignal;
  includeAll?: boolean;
}): Promise<DscBridgeDetection> {
  const signal = options?.signal;
  const health = await fetchDscJson<{
    success?: boolean;
    status?: string;
    error?: string;
  }>(`${DSC_BRIDGE_CONFIG.certificateBaseUrl}/health`, {
    method: 'GET',
    cache: 'no-store',
    signal,
  });
  if (!health?.success || health.status !== 'online') {
    throw new Error(health?.error || 'Windows Certificate Store bridge is offline.');
  }

  const endpoint = options?.includeAll ? '/certificates?all=1' : '/certificates';
  const data = await fetchCertificateBridgeJson<WindowsStoreCertificatesResponse>(
    endpoint,
    {
    method: 'GET',
    signal,
    },
  );
  if (!data?.success || !Array.isArray(data.certificates)) {
    throw new Error(data?.error || 'Failed to read certificates from the Windows Certificate Store bridge.');
  }

  const mappedCertificates: DscCertificate[] = data.certificates.map((certificate) => {
    const certificateId = certificate.thumbprint || certificate.id;
    if (!certificateId) {
      throw new Error('Windows Certificate Store bridge returned a certificate without a thumbprint.');
    }
    return {
      id: certificateId,
      thumbprint: certificateId,
      holderName: certificate.holder || certificate.subject || 'Unknown certificate holder',
      holderOrg: '',
      issuer: certificate.issuerName || certificate.issuer || 'Unknown issuer',
      issuerFull: certificate.issuer,
      serialNumber: certificate.serialNumber || '',
      validFrom: certificate.validFrom || '',
      validTo: certificate.validTo || '',
      isExpired: certificate.status === 'expired',
      isSuitableForSigning: certificate.usable,
      keyUsage: Array.isArray(certificate.keyUsage) ? certificate.keyUsage : [],
      tokenName: 'Windows Certificate Store',
      tokenSerial: certificate.serialNumber || '',
      isTokenConnected: false,
      status: certificate.status === 'expired' ? 'expired' : certificate.usable ? 'valid' : 'invalid',
      statusMessage: Array.isArray(certificate.reasons) ? certificate.reasons.join(' ') : '',
      privateKeyAvailable: certificate.hasPrivateKey,
      certificateSource: 'windows_store',
      daysRemaining: typeof certificate.daysRemaining === 'number' && Number.isFinite(certificate.daysRemaining)
        ? certificate.daysRemaining
        : null,
      usable: certificate.usable,
      reasons: Array.isArray(certificate.reasons) ? certificate.reasons : [],
      warnings: Array.isArray(certificate.warnings) ? certificate.warnings : [],
    };
  });
  const certificates = mappedCertificates.filter((certificate) => certificate.usable);
  const hiddenCertificates = mappedCertificates.filter((certificate) => !certificate.usable);
  const usableCount = typeof data.usableCount === 'number' && Number.isFinite(data.usableCount)
    ? data.usableCount
    : certificates.length;
  const hiddenCount = typeof data.hiddenCount === 'number' && Number.isFinite(data.hiddenCount)
    ? data.hiddenCount
    : hiddenCertificates.length;

  return {
    bridgeRunning: true,
    tokenConnected: false,
    certificates,
    hiddenCertificates,
    usableCount,
    hiddenCount,
    detectedMiddleware: [],
    statusMessage: usableCount > 0
      ? `${usableCount} usable certificate(s) found in Windows Certificate Store.`
      : hiddenCount > 0
        ? 'Certificates found in Windows but none is usable.'
        : 'No certificates found in Windows CurrentUser\\My.',
    source: 'windows_store',
    scannedAt: data.scannedAt || new Date().toLocaleTimeString('en-IN'),
  };
}

export function isUsableWindowsStoreCertificate(cert?: DscCertificate | null): boolean {
  if (
    !cert ||
    cert.certificateSource !== 'windows_store' ||
    !cert.thumbprint ||
    cert.status !== 'valid' ||
    cert.usable !== true ||
    cert.privateKeyAvailable !== true ||
    cert.isSuitableForSigning !== true ||
    cert.isExpired
  ) {
    return false;
  }

  const validFrom = Date.parse(cert.validFrom);
  const validTo = Date.parse(cert.validTo);
  const now = Date.now();
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || validFrom > now || validTo <= now) {
    return false;
  }

  const keyUsage = cert.keyUsage || [];
  return keyUsage.some((usage) => {
    const normalized = usage.replace(/[\s_-]/g, '').toLowerCase();
    return normalized === 'digitalsignature' ||
      normalized === 'nonrepudiation' ||
      normalized === 'contentcommitment';
  });
}

/**
 * Confirms that a selected usable certificate is still present in the Windows store.
 */
export async function testDscCertificateConnection(
  certificateId: string
): Promise<DscConnectionTestResult> {
  try {
    const detection = await detectLocalDscTokens();
    const certificate = detection.certificates.find(
      (item) => item.thumbprint?.toLowerCase() === certificateId.toLowerCase() ||
        item.id.toLowerCase() === certificateId.toLowerCase()
    );
    return {
      connected: detection.bridgeRunning,
      valid: Boolean(certificate),
      status: certificate ? 'Valid' : 'Invalid',
      message: certificate
        ? 'Certificate is available in the Windows Certificate Store. This check does not perform a signing operation.'
        : 'The selected certificate is not available as a usable Windows Certificate Store certificate.',
      certificate,
    };
  } catch (error) {
    return {
      connected: false,
      valid: false,
      status: 'Bridge Offline',
      message: error instanceof Error ? error.message : 'Windows Certificate Store bridge is offline.',
    };
  }
}

async function recordFailureAudit({
  invoiceId,
  certificate,
  errorDetails,
  dscStatus,
}: {
  invoiceId: string;
  certificate?: DscCertificate | null;
  errorDetails: string;
  dscStatus: 'Failed' | 'Certificate Expired' | 'Certificate Invalid';
}) {
  const user = getCurrentAppUser();
  if (!user.username) return;
  const body = JSON.stringify({
    invoiceId,
    certificateHolder: certificate?.holderName || 'N/A',
    certificateThumbprint: certificate?.thumbprint || certificate?.id || '',
    certificateSerialNumber: certificate?.serialNumber || 'N/A',
    certificateIssuer: certificate?.issuer || 'N/A',
    errorDetails,
    dscStatus,
  });
  const headers = {
    'Content-Type': 'application/json',
    'x-sikka-user-id': user.username,
  };
  try {
    await fetchDscJson(DSC_ENDPOINTS.audit, {
      method: 'POST',
      headers,
      body,
    });
  } catch {
    const key = `${invoiceId}:${Date.now()}:${pendingFailureAudits.size}`;
    pendingFailureAudits.set(key, {
      path: DSC_ENDPOINTS.audit,
      headers,
      body,
    });
    scheduleFailureAuditRetry();
  }
}

/**
 * Performs Windows Certificate Store DSC signing:
 * 1) Backend validates user permissions, IRN Complete status & builds the PDF ByteRange container.
 * 2) Local Windows bridge invokes the selected private key through CNG/CSP.
 * 3) Backend cryptographically verifies PKCS#7 signature, saves signed PDF, and logs audit trail.
 */
export async function signInvoiceWithHardwareDscToken({
  invoiceId,
  certificate,
}: {
  invoiceId: string;
  certificate: DscCertificate;
}): Promise<{
  success: boolean;
  dscSignature: DscSignatureMetadata;
}> {
  const user = getCurrentAppUser();
  if (!user.username) {
    throw new Error('User session not found. Please log in again.');
  }
  const signingCapability = await detectLocalDscSigningCapability();
  if (!signingCapability.certificateBridgeRunning) {
    await recordFailureAudit({
      invoiceId,
      certificate,
      errorDetails: signingCapability.certificateMessage,
      dscStatus: 'Failed',
    });
    throw new Error(signingCapability.certificateMessage);
  }
  if (!signingCapability.bridgeRunning) {
    await recordFailureAudit({
      invoiceId,
      certificate,
      errorDetails: signingCapability.message,
      dscStatus: 'Failed',
    });
    throw new Error(signingCapability.message);
  }
  if (certificate.certificateSource === 'windows_store') {
    if (!certificate.thumbprint) {
      throw new Error('The selected Windows certificate has no thumbprint.');
    }
    if (signingCapability.windowsStore !== true) {
      throw new Error(signingCapability.message);
    }
  }

  let prepareData: {
    preparedPdfBase64?: string;
    metadata?: DscSignatureMetadata;
    error?: string;
  };
  try {
    prepareData = await fetchDscJson(DSC_ENDPOINTS.prepare, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sikka-user-id': user.username,
      },
      body: JSON.stringify({ invoiceId, certificate }),
    });
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : 'Invoice failed backend DSC eligibility checks.';
    const failStatus =
      certificate.isExpired || certificate.status === 'expired'
        ? 'Certificate Expired'
        : certificate.status === 'invalid' || certificate.status === 'revoked'
          ? 'Certificate Invalid'
          : 'Failed';
    await recordFailureAudit({ invoiceId, certificate, errorDetails: message, dscStatus: failStatus });
    throw error;
  }
  if (!prepareData.preparedPdfBase64 || !prepareData.metadata) {
    const message = prepareData.error ||
      `DSC preparation response was incomplete (${DSC_ENDPOINTS.prepare}).`;
    await recordFailureAudit({ invoiceId, certificate, errorDetails: message, dscStatus: 'Failed' });
    throw new Error(message);
  }

  let signedPdfBase64 = '';
  try {
    const signData = await fetchSigningBridgeJson<{
      signedPdfBase64?: string;
      error?: string;
      code?: string;
    }>('/sign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        certificateId: certificate.thumbprint || certificate.id,
        preparedPdfBase64: prepareData.preparedPdfBase64,
      }),
    });

    if (!signData.signedPdfBase64) {
      const errMsg = signData.error ||
        `The Windows DSC signer returned no signed PDF (${DSC_BRIDGE_CONFIG.signingBaseUrl}/sign).`;
      throw new Error(errMsg);
    }
    signedPdfBase64 = signData.signedPdfBase64;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The Windows DSC signer failed to sign the PDF.';
    const failureMessage = message;
    await recordFailureAudit({
      invoiceId,
      certificate,
      errorDetails: failureMessage,
      dscStatus: /expired/i.test(failureMessage)
        ? 'Certificate Expired'
        : /not suitable|revoked|invalid cert/i.test(failureMessage)
          ? 'Certificate Invalid'
          : 'Failed',
    });
    throw new Error(failureMessage);
  }

  try {
    const finalizeData = await fetchDscJson<{
      success?: boolean;
      dscSignature?: DscSignatureMetadata;
      error?: string;
    }>(DSC_ENDPOINTS.finalize, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sikka-user-id': user.username,
      },
      body: JSON.stringify({
        invoiceId,
        signedPdfBase64,
        metadata: prepareData.metadata,
        certificateValidity: {
          validFrom: certificate.validFrom,
          validTo: certificate.validTo,
        },
      }),
    });
    if (!finalizeData.success || !finalizeData.dscSignature) {
      throw new Error(finalizeData.error || 'Backend verification of DSC signature failed.');
    }

    return {
      success: true,
      dscSignature: finalizeData.dscSignature,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Backend verification of DSC signature failed.';
    await recordFailureAudit({ invoiceId, certificate, errorDetails: message, dscStatus: 'Failed' });
    throw error;
  }
}

export async function fetchDscAuditHistory(invoiceNumber: string): Promise<DscAuditLog[]> {
  const user = getCurrentAppUser();
  if (!user.username) return [];
  const data = await fetchDscJson<DscAuditLog[]>(
    `${DSC_ENDPOINTS.audit}?invoiceNumber=${encodeURIComponent(invoiceNumber)}`,
    {
      cache: 'no-store',
      headers: {
        'x-sikka-user-id': user.username,
      },
    }
  );
  return Array.isArray(data) ? data : [];
}

/**
 * Stores ONLY the selected certificate identifier (never PIN/secrets) in localStorage.
 */
export function getSavedDscCertificateId(): string | null {
  if (typeof window === 'undefined') return null;
  return (
    localStorage.getItem(SELECTED_CERT_KEY) ||
    localStorage.getItem('vf03_default_dsc_certificate')
  );
}

export function saveDefaultDscCertificateId(certificateId: string) {
  if (typeof window !== 'undefined') {
    localStorage.setItem(SELECTED_CERT_KEY, certificateId);
    localStorage.removeItem('vf03_default_dsc_certificate');
  }
}

export function clearSavedDscCertificateId() {
  if (typeof window !== 'undefined') {
    localStorage.removeItem(SELECTED_CERT_KEY);
    localStorage.removeItem('vf03_default_dsc_certificate');
  }
}
