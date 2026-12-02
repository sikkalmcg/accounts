import { NextResponse } from 'next/server';

export function dscJsonError(
  error: unknown,
  fallbackMessage: string,
  status = 500,
  details: Record<string, unknown> = {}
) {
  const isInvalidJson = error instanceof SyntaxError;
  const message = isInvalidJson
    ? 'Request body must contain valid JSON.'
    : error instanceof Error && error.message
      ? error.message
      : fallbackMessage;

  return NextResponse.json({
    success: false,
    error: message,
    ...details,
  }, {
    status: isInvalidJson ? 400 : status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export function dscMethodNotAllowed(allowedMethods: string) {
  return NextResponse.json({
    success: false,
    error: `Method not allowed. Use ${allowedMethods}.`,
  }, {
    status: 405,
    headers: {
      Allow: allowedMethods,
      'Cache-Control': 'no-store',
    },
  });
}

export function dscEndpointGone(message: string) {
  return NextResponse.json({
    success: false,
    error: message,
  }, {
    status: 410,
    headers: { 'Cache-Control': 'no-store' },
  });
}
