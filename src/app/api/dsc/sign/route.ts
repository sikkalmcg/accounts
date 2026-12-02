import { NextResponse } from 'next/server';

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
