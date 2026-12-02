import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { authenticateDscUser, getActiveDb } from '@/lib/dsc-auth';
import { DscSignatureVerificationError, finalizeHardwareSignedInvoice } from '@/lib/dsc-service';
import { dscJsonError, dscMethodNotAllowed } from '@/lib/dsc-api-response';

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateDscUser(request);
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { invoiceId, signedPdfBase64, metadata, certificateValidity } = await request.json();
    if (!invoiceId || !signedPdfBase64 || !metadata) {
      return NextResponse.json({ error: 'Missing signed DSC document or metadata.' }, { status: 400 });
    }

    const db = await getActiveDb();
    const filter = ObjectId.isValid(invoiceId) ? { _id: new ObjectId(invoiceId) } : { id: invoiceId };
    const inv = await db.collection('sales_invoices').findOne(filter);
    if (!inv) {
      return NextResponse.json({ error: 'Invoice not found.' }, { status: 404 });
    }

    const plantAuth = await authenticateDscUser(request, inv.plantId);
    if (!plantAuth.ok) {
      return NextResponse.json({ error: plantAuth.error }, { status: plantAuth.status });
    }

    const result = await finalizeHardwareSignedInvoice(
      invoiceId,
      signedPdfBase64,
      metadata,
      { username: auth.user.username, name: auth.user.name },
      certificateValidity
    );
    return NextResponse.json(result);
  } catch (error: unknown) {
    const message = error instanceof Error
      ? error.message
      : 'Unable to verify and finalize hardware DSC signature.';
    if (error instanceof DscSignatureVerificationError) {
      return dscJsonError(error, message, 400, { code: error.code, check: error.check });
    }
    return dscJsonError(error, message);
  }
}

export async function GET() {
  return dscMethodNotAllowed('POST');
}

export async function PUT() {
  return dscMethodNotAllowed('POST');
}

export async function PATCH() {
  return dscMethodNotAllowed('POST');
}

export async function DELETE() {
  return dscMethodNotAllowed('POST');
}

export async function OPTIONS() {
  return dscMethodNotAllowed('POST');
}
