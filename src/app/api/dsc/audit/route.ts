import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { authenticateDscUser, formatIstDateTime, getActiveDb, recordDscAuditEntry } from '@/lib/dsc-auth';
import { dscJsonError, dscMethodNotAllowed } from '@/lib/dsc-api-response';

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateDscUser(request);
    if (!auth.ok) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
    }

    const searchParams = request.nextUrl.searchParams;
    const invoiceNumber = searchParams.get('invoiceNumber');
    const invoiceId = searchParams.get('invoiceId');

    const db = await getActiveDb();
    const filter: any = {};
    if (invoiceNumber) filter.invoiceNumber = invoiceNumber;
    if (invoiceId) filter.invoiceId = invoiceId;

    if (!auth.user.isAdmin) {
      filter.plantId = { $in: auth.user.assignedPlantIds };
    }

    const logs = await db
      .collection('dsc_audit_logs')
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();
    return NextResponse.json(logs);
  } catch (error: unknown) {
    return dscJsonError(error, 'Failed to fetch DSC audit logs.');
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateDscUser(request);
    if (!auth.ok) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Request body must contain valid JSON.' },
        { status: 400 }
      );
    }
    const {
      invoiceId,
      invoiceNumber,
      certificateHolder,
      certificateThumbprint,
      certificateSerialNumber,
      certificateIssuer,
      errorDetails,
      dscStatus,
    } = body;

    if (!invoiceId && !invoiceNumber) {
      return NextResponse.json(
        { success: false, error: 'invoiceId or invoiceNumber is required.' },
        { status: 400 }
      );
    }

    const db = await getActiveDb();
    const invoiceKey = typeof invoiceId === 'string' ? invoiceId : '';
    const filter: Record<string, unknown> = invoiceKey
      ? (ObjectId.isValid(invoiceKey) ? { _id: new ObjectId(invoiceKey) } : { id: invoiceKey })
      : { invoiceNumber: String(invoiceNumber) };
    const inv = await db.collection('sales_invoices').findOne(filter);
    if (!inv) {
      return NextResponse.json({ success: false, error: 'Invoice not found.' }, { status: 404 });
    }

    const plantAuth = await authenticateDscUser(request, inv.plantId);
    if (!plantAuth.ok) {
      return NextResponse.json({ success: false, error: plantAuth.error }, { status: plantAuth.status });
    }

    const allowedFailureStatuses = ['Failed', 'Certificate Expired', 'Certificate Invalid'];
    const targetStatus = allowedFailureStatuses.includes(String(dscStatus || ''))
      ? String(dscStatus)
      : 'Failed';
    const now = new Date();
    const istTime = formatIstDateTime(now);
    const reason = String(errorDetails || 'Digital signature operation failed.');
    const invoiceIsSigned = inv.isDscSigned === true || inv.dscStatus === 'Signed';
    let invoiceStatus = invoiceIsSigned ? 'Signed' : targetStatus;
    let invoiceStatusUpdated = false;

    if (!invoiceIsSigned) {
      const updateResult = await db.collection('sales_invoices').updateOne(
        {
          ...filter,
          isDscSigned: { $ne: true },
          dscStatus: { $ne: 'Signed' },
        },
        {
          $set: {
            dscStatus: targetStatus,
            dscLastError: reason,
            updatedAt: now,
          },
        }
      );

      if (updateResult.matchedCount > 0) {
        invoiceStatusUpdated = true;
      } else {
        const latestInvoice = await db.collection('sales_invoices').findOne(filter, {
          projection: { isDscSigned: 1, dscStatus: 1 },
        });
        if (!latestInvoice) {
          return NextResponse.json({ error: 'Invoice not found.' }, { status: 404 });
        }
        if (latestInvoice.isDscSigned !== true && latestInvoice.dscStatus !== 'Signed') {
          throw new Error('Could not update the invoice failure status because it changed concurrently.');
        }
        invoiceStatus = 'Signed';
      }
    }

    await recordDscAuditEntry({
      invoiceId: inv._id ? inv._id.toString() : inv.id,
      invoiceNumber: inv.invoiceNumber,
      customerCode: inv.billTo || '',
      plantId: inv.plantId,
      invoiceVersion: 1,
      certificateHolder: typeof certificateHolder === 'string' && certificateHolder
        ? certificateHolder
        : 'N/A',
      certificateThumbprint: typeof certificateThumbprint === 'string'
        ? certificateThumbprint
        : '',
      certificateSerialNumber: typeof certificateSerialNumber === 'string' && certificateSerialNumber
        ? certificateSerialNumber
        : 'N/A',
      certificateIssuer: typeof certificateIssuer === 'string'
        ? certificateIssuer
        : 'N/A',
      signingDate: now.toISOString(),
      signingDateFormatted: istTime,
      userId: auth.user.username,
      userName: auth.user.name,
      signedBy: auth.user.username,
      validationStatus: targetStatus,
      signatureVerificationStatus: 'Failed',
      signingResult: 'Failed',
      status: 'Failed',
      failureReason: reason,
      errorDetails: reason,
      createdAt: now.toISOString(),
    });

    return NextResponse.json({
      success: true,
      dscStatus: targetStatus,
      invoiceStatus,
      invoiceStatusUpdated,
    });
  } catch (error: unknown) {
    return dscJsonError(error, 'Failed to record DSC failure audit entry.');
  }
}

export async function PUT() {
  return dscMethodNotAllowed('GET, POST');
}

export async function PATCH() {
  return dscMethodNotAllowed('GET, POST');
}

export async function DELETE() {
  return dscMethodNotAllowed('GET, POST');
}

export async function OPTIONS() {
  return dscMethodNotAllowed('GET, POST');
}
