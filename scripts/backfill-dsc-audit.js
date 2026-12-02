const path = require('node:path');
const dotenv = require('dotenv');
const { MongoClient } = require('mongodb');

dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });

const uri = process.env.MONGODB_URI;
if (!uri) {
  throw new Error('MONGODB_URI is not configured.');
}

const applyChanges = process.argv.includes('--apply');
const databaseName = process.env.MONGODB_DB || 'sikka_lmc';

function formatIstDateTime(value) {
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(value).replace(/,/g, '')} +05:30`;
}

async function main() {
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
  });

  try {
    await client.connect();
    const db = client.db(databaseName);
    const invoices = await db.collection('sales_invoices').find({
      $or: [{ isDscSigned: true }, { dscStatus: 'Signed' }],
      invoiceNumber: { $exists: true, $ne: '' },
      dscSignature: { $type: 'object' },
    }).toArray();
    const auditCollection = db.collection('dsc_audit_logs');
    let candidates = 0;
    let created = 0;
    let skippedWithoutMetadata = 0;

    for (const invoice of invoices) {
      const invoiceId = invoice._id?.toString() || invoice.id;
      const keys = [];
      if (invoice.invoiceNumber) keys.push({ invoiceNumber: invoice.invoiceNumber });
      if (invoiceId) keys.push({ invoiceId });
      if (!keys.length) continue;

      const existing = await auditCollection.findOne({ $or: keys }, { projection: { _id: 1 } });
      if (existing) continue;

      candidates += 1;
      const metadata = invoice.dscSignature || {};
      if (!metadata.signedAt && !invoice.updatedAt) {
        skippedWithoutMetadata += 1;
        continue;
      }

      const signedAt = new Date(metadata.signedAt || invoice.updatedAt);
      if (Number.isNaN(signedAt.getTime())) {
        skippedWithoutMetadata += 1;
        continue;
      }

      const entry = {
        invoiceId: invoiceId || '',
        invoiceNumber: invoice.invoiceNumber,
        customerCode: invoice.billTo || '',
        plantId: invoice.plantId || '',
        invoiceVersion: 1,
        certificateHolder: metadata.certificateHolder || 'Unknown',
        certificateThumbprint: metadata.certificateThumbprint || '',
        certificateSerialNumber: metadata.serialNumber || 'N/A',
        certificateIssuer: metadata.certificateIssuer || 'N/A',
        signingDate: signedAt.toISOString(),
        signingDateFormatted: metadata.signedAtFormatted || formatIstDateTime(signedAt),
        userId: metadata.signedBy || 'N/A',
        userName: metadata.signedByName || metadata.signedBy || 'N/A',
        signedBy: metadata.signedBy || 'N/A',
        validationStatus: metadata.validationStatus || 'Valid',
        signatureVerificationStatus: 'Backfilled from signed invoice metadata',
        signingResult: 'Success',
        documentHash: metadata.documentHash || '',
        signatureAlgorithm: metadata.signatureAlgorithm || '',
        signatureFormat: metadata.signatureFormat || '',
        status: 'Success',
        createdAt: signedAt.toISOString(),
      };

      if (applyChanges) {
        await auditCollection.insertOne(entry);
        created += 1;
      }
    }

    console.log(JSON.stringify({
      mode: applyChanges ? 'apply' : 'dry-run',
      signedInvoicesWithoutAudit: candidates,
      entriesCreated: created,
      skippedWithoutSignedMetadata: skippedWithoutMetadata,
    }));
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(`DSC audit backfill failed: ${error instanceof Error ? error.message : 'Unknown error.'}`);
  process.exitCode = 1;
});
