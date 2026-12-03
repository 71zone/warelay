import type { Capability, CommandContext } from '../ports.js';

/** How long a menu answer or a confirmation stays valid after it was offered. */
export const MENU_TTL_MS = 2 * 60_000;

/** What the very next message from a contact may answer. */
export type Pending =
  /** Typo hint: `commands` are command names in the order shown; `args` are the typo's arguments. */
  | { kind: 'hint'; commands: string[]; args: string[] }
  /** Numbered list: the next number runs `/<command> <n>`. */
  | { kind: 'pick'; command: string }
  /** Owner confirmation: `yes` runs the action if `needs` is still allowed. */
  | { kind: 'confirm'; needs: Capability; run: () => Promise<string> };

interface Entry { pending: Pending; at: number }

/** The owner's control chat and a contact's own chat never share a slot, even when their ids coincide. */
export function menuKey(ctx: Pick<CommandContext, 'contact' | 'ownerChat'>): string {
  return `${ctx.ownerChat ? 'owner' : 'contact'}:${ctx.contact}`;
}

/** In-memory, one slot per contact. Never persisted, so a restart or replay can never run a menu. */
export class MenuStore {
  private readonly entries = new Map<string, Entry>();

  set(key: string, pending: Pending, now: number): void {
    for (const [other, entry] of this.entries) if (now - entry.at > MENU_TTL_MS) this.entries.delete(other);
    this.entries.set(key, { pending, at: now });
  }

  /** Removes and returns the slot. Expired slots are removed and reported as absent, so every message consumes the menu. */
  take(key: string, now: number): Pending | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    return now - entry.at > MENU_TTL_MS ? null : entry.pending;
  }
}
