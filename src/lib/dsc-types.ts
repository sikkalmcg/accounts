export type DscRowStatus =
  | 'Pending'
  | 'Signed'
  | 'Failed'
  | 'Certificate Expired'
  | 'Certificate Invalid';

export interface DscCertificate {
  id: string;
  holderName: string;
  holderOrg: string;
  holderDepartment?: string;
  issuer: string;
  issuerFull?: string;
  serialNumber: string;
  validFrom: string;
  validTo: string;
  isExpired: boolean;
  isSuitableForSigning?: boolean;
  chainValid?: boolean;
  chainWarning?: string;
  certificateType?: string;
  keyUsage: string[];
  publicKeyAlgorithm?: string;
  keySize?: number;
  extendedKeyUsage?: string[];
  certificatePurpose?: string;
  tokenName: string;
  tokenSerial: string;
  tokenManufacturer?: string;
  tokenModel?: string;
  isTokenConnected: boolean;
  status:
    | 'valid'
    | 'expired'
    | 'revoked'
    | 'invalid'
    | 'private_key_unavailable'
    | 'disconnected'
    | 'pin_required';
  statusMessage?: string;
  thumbprint?: string;
  connectionStatus?: 'connected' | 'disconnected' | 'pin_required';
  providerName?: string;
  privateKeyAvailable?: boolean;
  requiresPin?: boolean;
  certificateSource?: 'windows_store' | 'usb_token';
  daysRemaining?: number | null;
  usable?: boolean;
  reasons?: string[];
  warnings?: string[];
}

export interface DscSignatureMetadata {
  isSigned: boolean;
  certificateHolder: string;
  certificateThumbprint?: string;
  certificateIssuer: string;
  serialNumber: string;
  tokenName: string;
  signedAt: string;
  signedAtFormatted: string;
  signedBy: string;
  signedByName: string;
  documentHash: string;
  signatureAlgorithm: string;
  signatureFormat: string;
  validationStatus: 'Valid' | 'Revoked' | 'Invalid';
  signedPdfData?: string;
}

export function formatDscSignatureDate(signedAt: string, fallback = ''): string {
  const date = new Date(signedAt);
  if (Number.isNaN(date.getTime())) return fallback || signedAt;

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value || '';

  return `${value('year')}.${value('month')}.${value('day')} ${value('hour')}:${value('minute')}:${value('second')} +05:30`;
}

export interface DscAuditLog {
  id?: string;
  invoiceId: string;
  invoiceNumber: string;
  customerCode?: string;
  plantId?: string;
  invoiceVersion: number;
  certificateHolder: string;
  certificateThumbprint?: string;
  certificateSerialNumber: string;
  certificateIssuer: string;
  certificateValidity?: {
    validFrom: string;
    validTo: string;
  };
  signingDate: string;
  signingDateFormatted: string;
  userId: string;
  userName: string;
  signedBy?: string;
  validationStatus: string;
  signatureVerificationStatus: string;
  signingResult: 'Success' | 'Failed';
  documentHash?: string;
  signatureAlgorithm?: string;
  signatureFormat?: string;
  status: 'Success' | 'Failed';
  failureReason?: string;
  errorDetails?: string;
  createdAt: string;
}
