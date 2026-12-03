import type { AdminPort, ContactId } from '../ports.js';
import { menuKey, type Pending } from './menu.js';
import type { Call, UsageRequest } from './types.js';

export function usage(key: string | null = null): UsageRequest {
  return { usage: key };
}

/** A whole-number target such as `3`; anything else is a name. */
export function numberOf(token: string | undefined): number | null {
  if (token === undefined || !/^\d{1,9}$/.test(token)) return null;
  return Number(token);
}

export function ageText(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

export type NameMatch<T> = { kind: 'one'; item: T } | { kind: 'none' } | { kind: 'many' };

/** An exact name (case-insensitive) wins; otherwise a prefix that only one item has. Anything else is not a unique match. */
export function matchName<T>(items: readonly T[], query: string, nameOf: (item: T) => string): NameMatch<T> {
  const wanted = query.trim().toLowerCase();
  const exact = items.filter(item => nameOf(item).toLowerCase() === wanted);
  const pool = exact.length ? exact : items.filter(item => nameOf(item).toLowerCase().startsWith(wanted));
  if (pool.length === 1 && pool[0] !== undefined) return { kind: 'one', item: pool[0] };
  return { kind: pool.length ? 'many' : 'none' };
}

/** A contact's name for owner replies; falls back to the number part of the id. */
export function contactLabel(admin: AdminPort, id: ContactId): string {
  return admin.contacts().find(contact => contact.contactId === id)?.name || id.split('@')[0] || id;
}

export function offer(call: Call, pending: Pending): void {
  call.menus.set(menuKey(call.ctx), pending, call.ctx.now);
}
