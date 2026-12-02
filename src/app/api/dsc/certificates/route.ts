import { NextResponse } from 'next/server';
import { dscMethodNotAllowed } from '@/lib/dsc-api-response';

export async function GET() {
  return NextResponse.json({
    success: false,
    error: 'Certificate detection is available only through the browser-to-local Sikka DSC Bridge connection.',
  }, {
    status: 410,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST() {
  return dscMethodNotAllowed('GET');
}

export async function PUT() {
  return dscMethodNotAllowed('GET');
}

export async function PATCH() {
  return dscMethodNotAllowed('GET');
}

export async function DELETE() {
  return dscMethodNotAllowed('GET');
}

export async function OPTIONS() {
  return dscMethodNotAllowed('GET');
}
