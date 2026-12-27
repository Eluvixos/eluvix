/**
 * Reference WatchTalk WebSocket Client (`:3591`) & Complication Payloads.
 */
export interface WatchTalkComplications {
  clusterShield: 'green' | 'amber' | 'red';
  nextCommitment: string;
  pendingApprovals: number;
  updatedAt?: string;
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

export interface WatchTalkClientEvents {
  onReady?: (info: { tenantId: string; deviceId: string; channel: string }) => void;
  onTranscript?: (text: string) => void;
  onReplyText?: (text: string) => void;
  onAudioFrame?: (bytes: ArrayBuffer) => void;
  onComplications?: (complications: WatchTalkComplications) => void;
  onError?: (message: string) => void;
  onClose?: () => void;
}

export class WatchTalkDuplexClient {
  private ws: WebSocket | null = null;
  private complications: WatchTalkComplications | null = null;
  private readonly url: string;
  private readonly events: WatchTalkClientEvents;

  constructor(baseHost: string, token: string, events: WatchTalkClientEvents = {}) {
    this.url = buildWatchTalkWsUrl(baseHost, token);
    this.events = events;
  }

  getLatestComplications(): WatchTalkComplications | null {
    return this.complications;
  }

  connect(): void {
    if (this.ws) return;
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.events.onAudioFrame?.(ev.data);
        return;
      }
      if (typeof ev.data !== 'string') return;
      let msg: any;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'ready') {
        this.events.onReady?.({
          tenantId: String(msg.tenantId || ''),
          deviceId: String(msg.deviceId || ''),
          channel: String(msg.channel || 'voice'),
        });
      } else if (msg.type === 'transcript') {
        this.events.onTranscript?.(String(msg.text || ''));
      } else if (msg.type === 'reply_text') {
        this.events.onReplyText?.(String(msg.text || ''));
      } else if (msg.type === 'complications') {
        this.complications = {
          clusterShield: msg.clusterShield || 'green',
          nextCommitment: String(msg.nextCommitment || ''),
          pendingApprovals: Number(msg.pendingApprovals ?? 0),
          updatedAt: msg.updatedAt,
        };
        this.events.onComplications?.(this.complications);
      } else if (msg.type === 'error') {
        this.events.onError?.(String(msg.message || msg.code || 'unknown_error'));
      }
    };
    ws.onerror = () => this.events.onError?.('websocket_error');
    ws.onclose = () => {
      this.ws = null;
      this.events.onClose?.();
    };
    this.ws = ws;
  }

  sendAudioFrame(bytes: Uint8Array | ArrayBuffer): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(bytes);
    }
  }

  sendTextTurn(text: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'text_turn', text }));
    }
  }

  sendBargeIn(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'barge_in' }));
    }
  }

  approveVoiceAction(approvalId: string, actionKind: string): boolean {
    if (!WATCHTALK_VOICE_ALLOWED_KINDS.has(actionKind.toLowerCase())) {
      this.events.onError?.(`Action '${actionKind}' requires a Passkey tap on phone.`);
      return false;
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'voice_approve', approvalId, actionKind }));
      return true;
    }
    return false;
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}
