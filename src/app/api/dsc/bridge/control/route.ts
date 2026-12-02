import { dscEndpointGone } from '@/lib/dsc-api-response';

const RETIRED_MESSAGE =
  'Remote DSC bridge control is disabled. Start Sikka DSC Bridge on this PC and use Check bridge.';

export async function GET() {
  return dscEndpointGone(RETIRED_MESSAGE);
}

export async function POST() {
  return dscEndpointGone(RETIRED_MESSAGE);
}

export async function PUT() {
  return dscEndpointGone(RETIRED_MESSAGE);
}

export async function PATCH() {
  return dscEndpointGone(RETIRED_MESSAGE);
}

export async function DELETE() {
  return dscEndpointGone(RETIRED_MESSAGE);
}

export async function OPTIONS() {
  return dscEndpointGone(RETIRED_MESSAGE);
}
