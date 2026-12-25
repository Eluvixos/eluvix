import { NextResponse } from 'next/server';
import { probeRouterHealth, fetchBillamaAccountStatus } from '@eluvixos/eluvix-core';

export const dynamic = 'force-dynamic';

export async function GET() {
  const [router, billama] = await Promise.all([
    probeRouterHealth(),
    fetchBillamaAccountStatus({}),
  ]);
  return NextResponse.json({
    status: 'ok',
    service: 'eluvix',
    version: '1.0.0',
    router,
    billama,
  });
}
