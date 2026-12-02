import type { DscAuditLog, DscCertificate, DscSignatureMetadata } from './dsc-types';

const DSC_ENDPOINTS = {
  discovery: 'http://127.0.0.1:17843',
  signer: 'http://127.0.0.1:17844',
  app: {
    bridgeControl: '/api/dsc/bridge/control',
    prepare: '/api/dsc/prepare',
    finalize: '/api/dsc/finalize',
    audit: '/api/dsc/audit',
  },
} as const;
const CLIENT_ID = 'Sikka-Accounts-VF03';
const SELECTED_CERT_KEY = 'vf03_selected_dsc_certificate';

let cachedBridgeSessionId: string | null = null;

function getDscRequestUrl(input: string): string {
  if (/^https?:\/\//i.test(input) || typeof window === 'undefined') return input;
  return new URL(input, window.location.origin).toString();
}

function getDscResponseError(data: unknown, response: Response, url: string): Error {
  const body = data && typeof data === 'object'
    ? data as { error?: unknown; code?: unknown }
    : {};
  const detail = typeof body.error === 'string'
    ? `${typeof body.code === 'string' ? `[${body.code}] ` : ''}${body.error}`
    : `DSC request failed (HTTP ${response.status}) from ${url}.`;
  return new Error(`${detail} (HTTP ${response.status})`);
}

async function parseDscJsonResponse<T>(response: Response, url: string): Promise<T> {
  const isOk = response.ok;
  const contentType = response.headers.get('content-type') || '';
  const isJson = /application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(contentType);
  if (!isJson) {
    const body = await response.text();
    const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType) ||
      /^\s*(?:<!doctype\s+html|<html\b|<head\b)/i.test(body);
    throw new Error(
      `Server returned ${isHtml ? 'HTML' : 'non-JSON content'} (status ${response.status}) from ${url}. Is the DSC bridge running the latest version?`
    );
  }

  let data: T;
  try {
    data = await response.json() as T;
  } catch {
    throw new Error(`Server returned invalid JSON (status ${response.status}) from ${url}.`);
  }
  if (!isOk) throw getDscResponseError(data, response, url);
  return data;
}

async function fetchDscJson<T>(input: string, init?: RequestInit): Promise<T> {
  const url = getDscRequestUrl(input);
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : 'Network request failed.';
    throw new Error(`Could not reach DSC endpoint ${url}: ${detail}`);
  }
  return parseDscJsonResponse<T>(response, url);
}

async function fetchBridgeJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const url = `${DSC_ENDPOINTS.signer}${path}`;
  let response: Response;
  try {
    response = await bridgeFetch(path, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : 'Network request failed.';
    throw new Error(`Could not reach DSC endpoint ${url}: ${detail}`);
  }
  return parseDscJsonResponse<T>(response, url);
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

export interface DscBridgeControlResult {
  success: boolean;
  message: string;
}

export interface DscSigningCapability {
  bridgeRunning: boolean;
  windowsStore: boolean | null;
  message: string;
}

export interface DscSavedPinStatus {
  saved: boolean;
  savedAt: string | null;
}

export async function getSavedDscPinStatus(
  certificateThumbprint: string
): Promise<DscSavedPinStatus> {
  const data = await fetchBridgeJson<Partial<DscSavedPinStatus> & { error?: string }>(
    `/pin/status?thumbprint=${encodeURIComponent(certificateThumbprint)}`
  );
  if (typeof data.saved !== 'boolean') {
    throw new Error(`The DSC bridge returned an invalid PIN status from ${DSC_ENDPOINTS.signer}/pin/status.`);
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

  const data = await fetchBridgeJson<Partial<DscSavedPinStatus> & {
    error?: string;
    code?: string;
  }>('/pin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ certificateId: certificateThumbprint, pin: trimmedPin }),
  });
  if (data.saved !== true) {
    throw new Error(data.error || `The local DSC bridge did not confirm PIN saving (${DSC_ENDPOINTS.signer}/pin).`);
  }
  return { saved: true, savedAt: typeof data.savedAt === 'string' ? data.savedAt : null };
}

export async function removeDscPin(certificateThumbprint: string): Promise<void> {
  await fetchBridgeJson<{ error?: string }>(
    `/pin?certificateId=${encodeURIComponent(certificateThumbprint)}`,
    { method: 'DELETE' }
  );
}

export async function controlLocalDscBridge(action: 'start' | 'restart'): Promise<DscBridgeControlResult> {
  try {
    const data = await fetchDscJson<{ success?: boolean; message?: string; error?: string }>(
      DSC_ENDPOINTS.app.bridgeControl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ action }),
      }
    );
    return {
      success: Boolean(data.success),
      message: data.error || data.message || 'Bridge control command completed.',
    };
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error
        ? error.message
        : 'Could not contact the local Sikka Account bridge-control service.',
    };
  }
}

export async function detectLocalDscSigningCapability(signal?: AbortSignal): Promise<DscSigningCapability> {
  try {
    const health = await fetchDscJson<{
      success?: boolean;
      status?: string;
      signing?: { windowsStore?: boolean };
      error?: string;
    }>(`${DSC_ENDPOINTS.signer}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
    if (!health.success || health.status !== 'online') {
      return {
        bridgeRunning: false,
        windowsStore: null,
        message: health.error || 'Windows DSC signing bridge is offline.',
      };
    }
    return {
      bridgeRunning: true,
      windowsStore: typeof health.signing?.windowsStore === 'boolean'
        ? health.signing.windowsStore
        : null,
      message: health.signing?.windowsStore === true
        ? 'Windows Certificate Store signing is supported.'
        : health.signing?.windowsStore === false
          ? 'This bridge does not support Windows Certificate Store signing.'
          : 'The bridge did not report Windows Certificate Store signing capability.',
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      bridgeRunning: false,
      windowsStore: null,
      message: error instanceof Error ? error.message : 'Windows DSC signing bridge is offline.',
    };
  }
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
  }>(`${DSC_ENDPOINTS.signer}/health`, {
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

async function bridgeFetch(
  path: string,
  init: RequestInit = {},
  retryOn401 = true
): Promise<Response> {
  if (!cachedBridgeSessionId) {
    await ensureBridgeHandshake(init.signal || undefined);
  }

  const res = await fetch(`${DSC_ENDPOINTS.signer}${path}`, {
    ...init,
    cache: 'no-store',
    headers: {
      ...(init.headers || {}),
      'X-Sikka-Dsc-Client': CLIENT_ID,
      'X-Sikka-Bridge-Session': cachedBridgeSessionId || '',
    },
  });

  if (res.status === 401 && retryOn401) {
    cachedBridgeSessionId = null;
    await ensureBridgeHandshake(init.signal || undefined);
    return bridgeFetch(path, init, false);
  }

  return res;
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
  }>(`${DSC_ENDPOINTS.discovery}/health`, {
    method: 'GET',
    cache: 'no-store',
    signal,
  });
  if (!health?.success || health.status !== 'online') {
    throw new Error(health?.error || 'Windows Certificate Store bridge is offline.');
  }

  const endpoint = options?.includeAll ? '/certificates?all=1' : '/certificates';
  const data = await fetchDscJson<WindowsStoreCertificatesResponse>(
    `${DSC_ENDPOINTS.discovery}${endpoint}`,
    {
      method: 'GET',
      cache: 'no-store',
      signal,
    }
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
  try {
    await fetchDscJson(DSC_ENDPOINTS.app.audit, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-sikka-user-id': user.username,
      },
      body: JSON.stringify({
        invoiceId,
        certificateHolder: certificate?.holderName || 'N/A',
        certificateThumbprint: certificate?.thumbprint || certificate?.id || '',
        certificateSerialNumber: certificate?.serialNumber || 'N/A',
        certificateIssuer: certificate?.issuer || 'N/A',
        errorDetails,
        dscStatus,
      }),
    });
  } catch (error) {
    console.error(
      'Failed to record DSC failure audit:',
      error instanceof Error ? error.message : 'Unknown audit error.'
    );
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
  if (certificate.certificateSource === 'windows_store') {
    if (!certificate.thumbprint) {
      throw new Error('The selected Windows certificate has no thumbprint.');
    }
    const signingCapability = await detectLocalDscSigningCapability();
    if (!signingCapability.bridgeRunning) {
      throw new Error(signingCapability.message);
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
    prepareData = await fetchDscJson(DSC_ENDPOINTS.app.prepare, {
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
      `DSC preparation response was incomplete (${DSC_ENDPOINTS.app.prepare}).`;
    await recordFailureAudit({ invoiceId, certificate, errorDetails: message, dscStatus: 'Failed' });
    throw new Error(message);
  }

  let signedPdfBase64 = '';
  try {
    const signData = await fetchBridgeJson<{
      signedPdfBase64?: string;
      error?: string;
      code?: string;
    }>('/sign-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        certificateId: certificate.thumbprint || certificate.id,
        preparedPdfBase64: prepareData.preparedPdfBase64,
      }),
    });

    if (!signData.signedPdfBase64) {
      const errMsg = signData.error ||
        `The Windows DSC signer returned no signed PDF (${DSC_ENDPOINTS.signer}/sign-pdf).`;
      throw new Error(errMsg);
    }
    signedPdfBase64 = signData.signedPdfBase64;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The Windows DSC signer failed to sign the PDF.';
    const isNetworkErr =
      (error instanceof Error && error.name === 'TypeError') ||
      /Could not reach DSC endpoint|Failed to fetch|NetworkError|ECONNREFUSED/i.test(message);
    const failureMessage = isNetworkErr
      ? 'Local Windows DSC signing bridge is unreachable. Start the DSC bridges and try again.'
      : message;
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
    }>(DSC_ENDPOINTS.app.finalize, {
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
    if (/Server returned (?:HTML|non-JSON content|invalid JSON)|Could not reach DSC endpoint/.test(message)) {
      await recordFailureAudit({ invoiceId, certificate, errorDetails: message, dscStatus: 'Failed' });
    }
    throw error;
  }
}

export async function fetchDscAuditHistory(invoiceNumber: string): Promise<DscAuditLog[]> {
  const user = getCurrentAppUser();
  if (!user.username) return [];
  const data = await fetchDscJson<DscAuditLog[]>(
    `${DSC_ENDPOINTS.app.audit}?invoiceNumber=${encodeURIComponent(invoiceNumber)}`,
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
