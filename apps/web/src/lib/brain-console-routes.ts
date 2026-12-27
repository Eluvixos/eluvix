import { NextResponse } from 'next/server';
import {
  AUTONOMY_TASKS,
  SecretaryConsoleError,
  type AutonomyDefaults,
  type ScopeManifest,
} from '@eluvixos/eluvix-core';
import {
  checkManifestScope,
  requireBrainMemoryCaller,
  type BrainMemoryCaller,
} from './brain-memory-routes';

export async function requireBrainConsoleCaller(
  req: Request,
  opts: { write?: boolean } = {}
): Promise<
  | { ok: true; caller: BrainMemoryCaller; manifest: ScopeManifest | null; effectiveScope?: string }
  | { ok: false; response: NextResponse }
> {
  const auth = await requireBrainMemoryCaller(req, opts);
  if (!auth.ok) return auth;
  const gate = checkManifestScope(req, auth.caller);
  if (!gate.ok) return gate;
  return {
    ok: true,
    caller: auth.caller,
    manifest: gate.manifest,
    effectiveScope: gate.effectiveScope,
  };
}

export function consoleErrorResponse(err: unknown): NextResponse {
  if (err instanceof SecretaryConsoleError) {
    return NextResponse.json(
      { error: { message: err.message, code: err.code } },
      { status: err.code === 'not_found' ? 404 : 400 }
    );
  }
  throw err;
}

export function autonomyResponseBody(defaults: AutonomyDefaults) {
  return {
    ownerId: defaults.ownerId,
    defaultMode: defaults.defaultMode,
    overrides: defaults.overrides,
    autonomyPerTask: defaults.effective,
    tasks: AUTONOMY_TASKS.map((t) => ({
      task: t.task,
      approval: t.approval,
      scopes: t.scopes,
      mode: defaults.effective[t.task],
      source: defaults.overrides[t.task] ? 'owner' : 'default',
    })),
    updatedAt: defaults.updatedAt,
  };
}
