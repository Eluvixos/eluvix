/**
 * Reference WatchTalk WebSocket Client (`:3591`) & Complication Payloads.
 */
export interface WatchTalkComplications {
  clusterShield: 'green' | 'amber' | 'red';
  nextCommitment: string;
  pendingApprovals: number;
}

export const WATCHTALK_VOICE_ALLOWED_KINDS = new Set([
  'file-issue',
  'run-report',
  'delegate-work',
  'reminder-complete',
]);

export function buildWatchTalkWsUrl(baseHost: string, token: string): string {
  const host = baseHost.replace(/^https?:\/\//, '').replace(/^wss?:\/\//, '').replace(/\/+$/, '');
  return `wss://${host}/v1/voice?token=${encodeURIComponent(token)}`;
}
