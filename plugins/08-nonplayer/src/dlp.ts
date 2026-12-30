/**
 * Outbound Zero-Secret & Private-Network DLP Validator for Nonplayer (`@eluvix`).
 *
 * Scans outgoing record/message payloads before any network socket is opened.
 * Error messages report violation category IDs only — never the matched value.
 */

export interface DlpInspectionResult {
  ok: boolean;
  violations: string[];
}

export interface DlpInspectOptions {
  allowPrivateTopology?: boolean;
}

const SECRET_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'nonplayer-key', re: /\bnp[ki]_[A-Za-z0-9_-]{10,}/ },
  { id: 'eluvix-key', re: /\belx_[A-Za-z0-9_-]{10,}/ },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { id: 'multica-pat', re: /\bmul_[A-Za-z0-9_-]{12,}/ },
  { id: 'github-pat', re: /\bgh[pousr]_[A-Za-z0-9_]{16,}/ },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { id: 'bearer-header', re: /\bBearer\s+[A-Za-z0-9._-]{16,}/i },
  { id: 'encrypted-vault-blob', re: /\belxenc:v1:/ },
];

const PRIVATE_TOPOLOGY_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'rfc1918-10', re: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'rfc1918-192-168', re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'rfc1918-172-16', re: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'loopback-ipv4', re: /\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'tailscale-cgnat', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'internal-hostname', re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|lan|internal|home\.arpa|ts\.net)\b/i },
];

export function inspectNonplayerOutboundPayload(
  text: string,
  opts: DlpInspectOptions = {}
): DlpInspectionResult {
  const input = String(text ?? '');
  const violations: string[] = [];

  for (const pat of SECRET_PATTERNS) {
    if (pat.re.test(input)) violations.push(pat.id);
  }

  if (opts.allowPrivateTopology !== true) {
    for (const pat of PRIVATE_TOPOLOGY_PATTERNS) {
      if (pat.re.test(input)) violations.push(pat.id);
    }
  }

  return { ok: violations.length === 0, violations };
}

export function assertZeroSecretPublicPayload(
  payload: unknown,
  opts: DlpInspectOptions = {}
): void {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
  const result = inspectNonplayerOutboundPayload(serialized, opts);
  if (!result.ok) {
    throw new Error(
      `Nonplayer outbound payload blocked by zero-secret DLP (${result.violations.join(', ')}).`
    );
  }
}
