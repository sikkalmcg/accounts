import { DscCertificate, DscSignatureMetadata } from './dsc-types';
import { generateCryptographicSignedPdf, verifySignedPdfSignature } from './dsc-pdf-generator';
import { formatIstDateTime, getActiveDb, recordDscAuditEntry, validateInvoiceDscEligibility } from './dsc-auth';
import { ObjectId } from 'mongodb';
import { getMongoClient } from './mongodb';

export class DscSignatureVerificationError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly check: string
  ) {
    super(message);
    this.name = 'DscSignatureVerificationError';
  }
}

function getInvoiceFilter(invoiceId: string) {
  return ObjectId.isValid(invoiceId) ? { _id: new ObjectId(invoiceId) } : { id: invoiceId };
}

/**
 * Validates certificate suitability for digital document signing.
 */
export function validateCertificateForSigning(cert: Partial<DscCertificate> | null | undefined): {
  valid: boolean;
  status: 'Valid' | 'Certificate Expired' | 'Certificate Invalid';
  reason?: string;
} {
  if (!cert || !cert.id || !cert.serialNumber) {
    return { valid: false, status: 'Certificate Invalid', reason: 'No valid DSC certificate was selected.' };
  }
  const isWindowsStoreCertificate = cert.certificateSource === 'windows_store';
  if (
    isWindowsStoreCertificate &&
    (cert.status !== 'valid' || cert.usable !== true)
  ) {
    return {
      valid: false,
      status: 'Certificate Invalid',
      reason: cert.statusMessage || 'The selected Windows certificate is not usable for signing.',
    };
  }
  if (isWindowsStoreCertificate && !cert.thumbprint) {
    return { valid: false, status: 'Certificate Invalid', reason: 'The selected Windows certificate has no thumbprint.' };
  }
  if (!isWindowsStoreCertificate && !cert.isTokenConnected) {
    return { valid: false, status: 'Certificate Invalid', reason: 'USB DSC hardware token is not connected.' };
  }
  if (
    (isWindowsStoreCertificate && cert.privateKeyAvailable !== true) ||
    (!isWindowsStoreCertificate && cert.privateKeyAvailable === false)
  ) {
    return {
      valid: false,
      status: 'Certificate Invalid',
      reason: isWindowsStoreCertificate
        ? 'The selected Windows certificate has no accessible private key.'
        : 'Private key is not accessible on the USB DSC token.',
    };
  }
  const now = Date.now();
  const notBefore = cert.validFrom ? new Date(cert.validFrom).getTime() : 0;
  const notAfter = cert.validTo ? new Date(cert.validTo).getTime() : 0;
  if (
    isWindowsStoreCertificate &&
    (!Number.isFinite(notBefore) || !Number.isFinite(notAfter))
  ) {
    return { valid: false, status: 'Certificate Invalid', reason: 'Windows certificate validity dates could not be read.' };
  }
  if (cert.isExpired || cert.status === 'expired' || (notAfter && now >= notAfter) || (notBefore && now < notBefore)) {
    return { valid: false, status: 'Certificate Expired', reason: 'Selected DSC certificate has expired or is not yet valid.' };
  }
  if (cert.status === 'revoked' || cert.status === 'invalid' || cert.chainValid === false) {
    return {
      valid: false,
      status: 'Certificate Invalid',
      reason: cert.statusMessage || 'Selected DSC certificate failed validity or revocation check.',
    };
  }
  const keyUsage = cert.keyUsage || [];
  const allowsDigitalSigning = keyUsage.some((usage) => {
    const normalized = usage.replace(/[\s_-]/g, '').toLowerCase();
    return normalized === 'digitalsignature' ||
      normalized === 'nonrepudiation' ||
      normalized === 'contentcommitment';
  });
  if (
    cert.isSuitableForSigning === false ||
    (isWindowsStoreCertificate && (cert.isSuitableForSigning !== true || !allowsDigitalSigning))
  ) {
    return {
      valid: false,
      status: 'Certificate Invalid',
      reason: 'Selected certificate does not support Digital Signature / Non-Repudiation key usage.',
    };
  }
  return { valid: true, status: 'Valid' };
}

/**
 * Step 1 of Windows Certificate Store DSC signing:
 * Validates invoice eligibility on the backend, validates certificate metadata,
 * builds the complete signed-copy PDF with a PKCS#7 ByteRange placeholder, and returns
 * the PDF bytes for local Windows Certificate Store signing. Private keys stay local.
 */
export async function prepareInvoiceForHardwareSigning(
  invoiceId: string,
  certificate: DscCertificate,
  appUser: { username: string; name: string }
) {
  const certCheck = validateCertificateForSigning(certificate);
  if (!certCheck.valid) {
    throw new Error(certCheck.reason || 'Selected DSC certificate is invalid or expired.');
  }

  const db = await getActiveDb();
  const filter = getInvoiceFilter(invoiceId);
  const invoice = await db.collection('sales_invoices').findOne(filter);
  if (!invoice) {
    throw new Error('Invoice record not found.');
  }
  if (invoice.isDscSigned || invoice.dscStatus === 'Signed') {
    throw new Error('This invoice has already been digitally signed.');
  }

  const eligibility = validateInvoiceDscEligibility(invoice);
  if (!eligibility.eligible) {
    throw new Error(eligibility.reason || 'Invoice is not eligible for DSC digital signing.');
  }

  const allFirms = await db.collection('firms').find({}).toArray();
  const firm = invoice.snapshotFirm || allFirms.find((f: any) => {
    const plants: string[] = Array.isArray(f.assignedPlantIds) && f.assignedPlantIds.length > 0
      ? f.assignedPlantIds
      : Array.isArray(f.plantIds) && f.plantIds.length > 0
        ? f.plantIds
        : f.plantId
          ? [f.plantId]
          : [];
    return plants.includes(invoice.plantId);
  });

  const customers = await db.collection('customers').find({}).toArray();
  const customerMap: Record<string, any> = {};
  customers.forEach((customer: any) => {
    customerMap[customer.customerId] = customer;
  });

  const now = new Date();
  const metadata: DscSignatureMetadata = {
    isSigned: true,
    certificateHolder: certificate.holderName,
    certificateThumbprint: certificate.thumbprint || certificate.id,
    certificateIssuer: certificate.issuer,
    serialNumber: certificate.serialNumber,
    tokenName: certificate.tokenName,
    signedAt: now.toISOString(),
    signedAtFormatted: formatIstDateTime(now),
    signedBy: appUser.username,
    signedByName: certificate.holderName,
    documentHash: '',
    signatureAlgorithm: 'SHA256withRSA',
    signatureFormat: 'PAdES / PKCS#7 Detached (ISO 32000-1)',
    validationStatus: 'Valid',
  };

  const prepared = await generateCryptographicSignedPdf({
    invoice,
    firm,
    customerMap,
    dscMetadata: metadata,
  });

  metadata.documentHash = prepared.documentHash;

  return {
    preparedPdfBase64: prepared.base64DataUri.replace(/^data:application\/pdf;base64,/, ''),
    metadata,
    invoice: {
      id: invoice._id ? invoice._id.toString() : invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      customerCode: invoice.billTo || '',
      plantId: invoice.plantId,
    },
  };
}

/**
 * Step 3 of Windows Certificate Store DSC signing:
 * Verifies the cryptographic PKCS#7 detached signature inside the signed PDF returned
 * by the local Windows bridge, persists the signed PDF without altering original invoice
 * or IRN fields, and writes an immutable entry to dsc_audit_logs.
 */
export async function finalizeHardwareSignedInvoice(
  invoiceId: string,
  signedPdfBase64: string,
  metadata: DscSignatureMetadata,
  appUser: { username: string; name: string },
  certificateValidity?: { validFrom: string; validTo: string }
) {
  if (!signedPdfBase64 || !metadata?.serialNumber) {
    throw new Error('Missing cryptographically signed PDF or certificate metadata.');
  }

  const db = await getActiveDb();
  const filter = getInvoiceFilter(invoiceId);
  const invoice = await db.collection('sales_invoices').findOne(filter);
  if (!invoice) {
    throw new Error('Invoice record not found.');
  }
  if (invoice.isDscSigned || invoice.dscStatus === 'Signed') {
    throw new Error('This invoice has already been digitally signed.');
  }

  const eligibility = validateInvoiceDscEligibility(invoice);
  if (!eligibility.eligible) {
    throw new Error(eligibility.reason || 'Invoice is not eligible for DSC digital signing.');
  }

  const pdfBuffer = Buffer.from(signedPdfBase64, 'base64');
  const verification = await verifySignedPdfSignature(
    pdfBuffer,
    metadata.serialNumber,
    metadata.certificateThumbprint,
    metadata.certificateHolder
  );

  const now = new Date();
  const istTime = metadata.signedAtFormatted || formatIstDateTime(now);
  const resolvedId = invoice._id ? invoice._id.toString() : invoice.id;

  if (!verification.valid) {
    await db.collection('sales_invoices').updateOne({ ...filter, isDscSigned: { $ne: true } }, {
      $set: {
        dscStatus: 'Failed',
        dscLastError: verification.reason || 'Digital signature verification failed.',
        updatedAt: now,
      },
    });

    await recordDscAuditEntry({
      invoiceId: resolvedId,
      invoiceNumber: invoice.invoiceNumber,
      customerCode: invoice.billTo || '',
      plantId: invoice.plantId,
      invoiceVersion: 1,
      certificateHolder: metadata.certificateHolder || 'Unknown',
      certificateThumbprint: verification.signerThumbprint || metadata.certificateThumbprint || '',
      certificateSerialNumber: metadata.serialNumber || '',
      certificateIssuer: metadata.certificateIssuer || '',
      certificateValidity,
      signingDate: now.toISOString(),
      signingDateFormatted: istTime,
      userId: appUser.username,
      userName: appUser.name || appUser.username,
      signedBy: appUser.username,
      validationStatus: 'Invalid',
      signatureVerificationStatus: 'Verification Failed',
      signingResult: 'Failed',
      documentHash: verification.documentHash || metadata.documentHash || '',
      signatureAlgorithm: metadata.signatureAlgorithm || 'SHA256withRSA',
      signatureFormat: metadata.signatureFormat || 'PAdES / PKCS#7 Detached',
      status: 'Failed',
      failureReason: verification.reason || 'Signature verification failed.',
      errorDetails: verification.reason || 'Signature verification failed.',
      createdAt: now.toISOString(),
    });

    throw new DscSignatureVerificationError(
      verification.reason || 'Signed PDF failed cryptographic signature verification.',
      verification.code || 'DSC_SIGNATURE_VERIFICATION_FAILED',
      verification.check || 'PDF/CMS verification'
    );
  }

  const finalMetadata: DscSignatureMetadata = {
    ...metadata,
    isSigned: true,
    certificateHolder: verification.signerCommonName || metadata.certificateHolder,
    certificateThumbprint: verification.signerThumbprint || metadata.certificateThumbprint,
    signedAt: now.toISOString(),
    signedAtFormatted: istTime,
    signedBy: appUser.username,
    signedByName: verification.signerCommonName || metadata.certificateHolder,
    documentHash: verification.documentHash || metadata.documentHash,
    validationStatus: 'Valid',
  };

  const pdfData = `data:application/pdf;base64,${signedPdfBase64}`;

  // Update only DSC signature fields; never modify IRN, invoiceNumber, totals, or items.
  const successAuditEntry = {
    invoiceId: resolvedId,
    invoiceNumber: invoice.invoiceNumber,
    customerCode: invoice.billTo || '',
    plantId: invoice.plantId,
    invoiceVersion: 1,
    certificateHolder: finalMetadata.certificateHolder,
    certificateThumbprint: finalMetadata.certificateThumbprint || '',
    certificateSerialNumber: finalMetadata.serialNumber,
    certificateIssuer: finalMetadata.certificateIssuer,
    certificateValidity,
    signingDate: finalMetadata.signedAt,
    signingDateFormatted: finalMetadata.signedAtFormatted,
    userId: appUser.username,
    userName: appUser.name || appUser.username,
    signedBy: appUser.username,
    validationStatus: 'Valid',
    signatureVerificationStatus: 'Verified',
    signingResult: 'Success',
    documentHash: finalMetadata.documentHash,
    signatureAlgorithm: finalMetadata.signatureAlgorithm,
    signatureFormat: finalMetadata.signatureFormat,
    status: 'Success',
    createdAt: finalMetadata.signedAt,
  } satisfies Parameters<typeof recordDscAuditEntry>[0];

  const session = (await getMongoClient()).startSession();
  try {
    await session.withTransaction(async () => {
      const updateResult = await db.collection('sales_invoices').updateOne(
        { ...filter, isDscSigned: { $ne: true }, dscStatus: { $ne: 'Signed' } },
        {
          $set: {
            isDscSigned: true,
            dscStatus: 'Signed',
            dscLastError: null,
            dscSignature: finalMetadata,
            signedPdfData: pdfData,
            updatedAt: now,
          },
        },
        { session }
      );
      if (updateResult.matchedCount === 0) {
        throw new Error('Invoice was signed by another request before this signature could be saved.');
      }

      await recordDscAuditEntry(successAuditEntry, session);
    });
  } finally {
    await session.endSession();
  }

  return {
    success: true,
    dscSignature: {
      ...finalMetadata,
      signedPdfData: pdfData,
    },
  };
}
