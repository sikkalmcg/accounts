import { NextResponse } from 'next/server';
import { detectAllDscTokens } from '@/lib/dsc-scanner';

export async function GET() {
  const result = await detectAllDscTokens();
  return NextResponse.json(result, {
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });
}
