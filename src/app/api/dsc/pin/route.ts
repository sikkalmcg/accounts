import { NextResponse } from 'next/server';

const GONE_RESPONSE = {
  success: false,
  error: 'This endpoint is retired. Manage the smart-card PIN through the local Windows DSC bridge in DSC Settings.',
};

export async function GET() {
  return NextResponse.json(GONE_RESPONSE, { status: 410 });
}

export async function POST() {
  return NextResponse.json(GONE_RESPONSE, { status: 410 });
}

export async function DELETE() {
  return NextResponse.json(GONE_RESPONSE, { status: 410 });
}
