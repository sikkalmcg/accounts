import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { authenticateDscUser, getActiveDb } from '@/lib/dsc-auth';
import { prepareInvoiceForHardwareSigning } from '@/lib/dsc-service';
import { dscJsonError, dscMethodNotAllowed } from '@/lib/dsc-api-response';

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateDscUser(request);
    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { invoiceId, certificate } = await request.json();
    if (!invoiceId || !certificate) {
      return NextResponse.json({ error: 'invoiceId and certificate are required.' }, { status: 400 });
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

    const prepared = await prepareInvoiceForHardwareSigning(invoiceId, certificate, {
      username: auth.user.username,
      name: auth.user.name,
    });
    return NextResponse.json(prepared);
  } catch (error: unknown) {
    return dscJsonError(error, 'Unable to prepare invoice for DSC signing.', 400);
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
