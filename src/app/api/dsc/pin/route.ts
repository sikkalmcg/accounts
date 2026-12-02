import { NextResponse } from 'next/server';
import { dscMethodNotAllowed } from '@/lib/dsc-api-response';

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

export async function PUT() {
  return dscMethodNotAllowed('GET, POST, DELETE');
}

export async function PATCH() {
  return dscMethodNotAllowed('GET, POST, DELETE');
}

export async function OPTIONS() {
  return dscMethodNotAllowed('GET, POST, DELETE');
}
