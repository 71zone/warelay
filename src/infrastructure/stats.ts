import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BridgeEvent } from '../core/events.js';
import { EVENTS_FILE } from './log-file.js';

interface Bucket {
  name: string;
  messages: number;
  commands: number;
  forwarded: number;
  replied: number;
  failed: Record<string, number>;
  providers: Record<string, number>;
  accept: number[];
  total: number[];
  first: number;
  last: number;
  errors: Record<string, number>;
}

const empty = (name: string): Bucket => ({ name, messages: 0, commands: 0, forwarded: 0, replied: 0, failed: {}, providers: {}, accept: [], total: [], first: Infinity, last: 0, errors: {} });

function readEvents(dataDir: string): BridgeEvent[] {
  const events: BridgeEvent[] = [];
  const base = join(dataDir, EVENTS_FILE);
  for (let index = 9; index >= 0; index--) {
    const path = index === 0 ? base : `${base}.${index}`;
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line) continue;
      try { events.push(JSON.parse(line) as BridgeEvent); } catch { /* a torn last line */ }
    }
  }
  return events;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}
const seconds = (ms: number | null): string => ms === null ? '-' : `${(ms / 1000).toFixed(1)}s`;
const count = (record: Record<string, number>): string => Object.entries(record).sort((a, b) => b[1] - a[1]).map(([key, value]) => `${key} ${value}`).join(', ') || '-';

function tally(buckets: Bucket[], event: BridgeEvent): void {
  for (const bucket of buckets) {
    bucket.first = Math.min(bucket.first, event.t); bucket.last = Math.max(bucket.last, event.t);
    switch (event.type) {
      case 'message_in': bucket.messages++; break;
      case 'command': bucket.commands++; break;
      case 'forward_start': bucket.forwarded++; bucket.providers[event.provider] = (bucket.providers[event.provider] ?? 0) + 1; break;
      case 'accepted': bucket.accept.push(event.ms); break;
      case 'sent': bucket.replied++; bucket.total.push(event.totalMs); break;
      case 'failed': {
        bucket.failed[event.stage] = (bucket.failed[event.stage] ?? 0) + 1;
        const key = event.error.replace(/\d+/g, 'N').slice(0, 90);
        bucket.errors[key] = (bucket.errors[key] ?? 0) + 1;
        break;
      }
      default: break;
    }
  }
}

function describeBucket(bucket: Bucket): string {
  const span = bucket.messages + bucket.commands + bucket.forwarded === 0 ? '' : `${new Date(bucket.first).toLocaleString()} → ${new Date(bucket.last).toLocaleString()}`;
  const failed = Object.values(bucket.failed).reduce((a, b) => a + b, 0);
  const lines = [
    `${bucket.name}  ${span}`,
    `  messages ${bucket.messages} · commands ${bucket.commands} · forwarded ${bucket.forwarded} · replied ${bucket.replied} · failed ${failed}${failed ? ` (${count(bucket.failed)})` : ''}`,
    `  assistants: ${count(bucket.providers)}`,
    `  time to accept: p50 ${seconds(percentile(bucket.accept, 0.5))} · p95 ${seconds(percentile(bucket.accept, 0.95))}   time to reply sent: p50 ${seconds(percentile(bucket.total, 0.5))} · p95 ${seconds(percentile(bucket.total, 0.95))}`,
  ];
  if (failed) lines.push(`  top errors: ${count(bucket.errors).split(', ').slice(0, 3).join(' | ')}`);
  return lines.join('\n');
}

/** Per-contact and overall analysis of `events.jsonl`. `contact` filters by a case-insensitive part of the name or contact id. */
export function renderStats(dataDir: string, contact?: string): string {
  const events = readEvents(dataDir);
  if (events.length === 0) return 'No events recorded yet. They are written while warelay runs, to events.jsonl in the data directory.\n';
  const wants = (name: string, id: string): boolean => !contact || `${name} ${id}`.toLowerCase().includes(contact.toLowerCase());
  const overall = empty('Overall');
  const byContact = new Map<string, Bucket>();
  for (const event of events) {
    if (!event.contactId) continue;
    const bucket = byContact.get(event.contactId) ?? empty(event.name || event.contactId);
    byContact.set(event.contactId, bucket);
    bucket.name = event.name || bucket.name;
  }
  for (const event of events) {
    if (!event.contactId) continue;
    const bucket = byContact.get(event.contactId)!;
    tally(wants(bucket.name, event.contactId) ? [overall, bucket] : [bucket], event);
  }
  const shown = [...byContact.entries()].filter(([id, bucket]) => wants(bucket.name, id)).map(([, bucket]) => bucket).sort((a, b) => b.messages - a.messages);
  return `${[describeBucket(overall), ...shown.map(describeBucket)].join('\n\n')}\n\n${events.length} events\n`;
}
