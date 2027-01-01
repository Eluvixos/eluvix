import { NextResponse } from 'next/server';
import { BRAIN_VERSION } from '@/lib/brain-health';

export const dynamic = 'force-dynamic';

/** Liveness: process is up and routing. No dependency probes. */
export async function GET() {
  return NextResponse.json({ status: 'ok', service: 'eluvix', version: BRAIN_VERSION });
}
