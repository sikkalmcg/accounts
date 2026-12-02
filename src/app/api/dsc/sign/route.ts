import { NextResponse } from 'next/server';
import { dscMethodNotAllowed } from '@/lib/dsc-api-response';

export async function POST() {
  return NextResponse.json(
    {
      success: false,
      error:
        'Direct server-side signing is disabled. Invoices must be signed using the local Windows USB DSC Token Bridge (/api/dsc/prepare -> local bridge -> /api/dsc/finalize).',
    },
    { status: 410 }
  );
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
