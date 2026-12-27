/**
 * TLS certificate loader for Eluvix Brain (`:3590` / `:3591`).
 * Supports explicit cert/key paths (mkcert / ACME) or generates a local
 * self-signed EC P-256 certificate via openssl when absent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getAppPaths } from '../paths.js';

export interface LocalTlsCert {
  cert: Buffer;
  key: Buffer;
  certPath: string;
  keyPath: string;
  source: 'configured' | 'existing' | 'generated';
}

export function getOrCreateBrainTlsCert(opts: {
  certPath?: string;
  keyPath?: string;
  commonName?: string;
} = {}): LocalTlsCert {
  const envCert = opts.certPath || process.env.ELUVIX_TLS_CERT;
  const envKey = opts.keyPath || process.env.ELUVIX_TLS_KEY;
  if (envCert && envKey && fs.existsSync(/*turbopackIgnore: true*/ envCert) && fs.existsSync(/*turbopackIgnore: true*/ envKey)) {
    return {
      cert: fs.readFileSync(/*turbopackIgnore: true*/ envCert),
      key: fs.readFileSync(/*turbopackIgnore: true*/ envKey),
      certPath: envCert,
      keyPath: envKey,
      source: 'configured',
    };
  }

  const { configDir } = getAppPaths('eluvix');
  const tlsDir = path.join(configDir, 'tls');
  const certPath = path.join(tlsDir, 'brain.crt');
  const keyPath = path.join(tlsDir, 'brain.key');

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    return {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
      certPath,
      keyPath,
      source: 'existing',
    };
  }

  fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  const cn = (opts.commonName || 'localhost').replace(/[^A-Za-z0-9.-]/g, '');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey', 'ec',
      '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout', keyPath,
      '-out', certPath,
      '-days', '825',
      '-subj', `/CN=${cn}`,
      '-addext', `subjectAltName=DNS:${cn},DNS:localhost,DNS:brain.eluvix.svc.cluster.local,IP:127.0.0.1,IP:::1`,
    ],
    { stdio: 'pipe' }
  );
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    // Non-POSIX filesystem.
  }

  return {
    cert: fs.readFileSync(certPath),
    key: fs.readFileSync(keyPath),
    certPath,
    keyPath,
    source: 'generated',
  };
}
