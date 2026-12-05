/**
 * One structured fact about what the bridge did, written as a JSON line to `events.jsonl` for later analysis (`warelay stats`).
 * Events carry ids, counts and timings, never message text. `t` is the epoch ms the event happened.
 */
export type BridgeEvent = { t: number; contactId: string; name: string } & (
  | { type: 'message_in'; messageId: string; chars: number; attachments: number; owner: boolean }
  | { type: 'command'; command: string; ok: boolean }
  | { type: 'forward_start'; messageId: string; provider: string; conversation: string }
  | { type: 'accepted'; messageId: string; provider: string; ms: number }
  | { type: 'reply_ready'; messageId: string; provider: string; ms: number; chars: number }
  | { type: 'sent'; messageId: string; provider: string; sendMs: number; totalMs: number }
  | { type: 'failed'; messageId: string; provider: string; stage: 'unavailable' | 'after_accept' | 'before_accept'; ms: number; error: string }
  | { type: 'retry'; provider: string; error: string }
);
export type EventSink = (event: BridgeEvent) => void;
