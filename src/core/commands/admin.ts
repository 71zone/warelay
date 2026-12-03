import { formatConversationTtl, parseConversationTtl } from '../duration.js';
import { CAPABILITIES, OWNER_ONLY_CAPABILITIES, type Capability, type ContactId, type ContactSummary, type Outcome } from '../ports.js';
import { contactLabel, offer, usage } from './support.js';
import type { Call, CommandSpec, HandlerResult } from './types.js';

const MAX_CONTACTS_LISTED = 25;
const MAX_QUOTA = 1000;

function isCapability(word: string): word is Capability {
  return (CAPABILITIES as readonly string[]).includes(word);
}

function resolve(call: Call, query: string): Outcome<ContactId> {
  return call.services.admin.resolveContact(query);
}

/** Splits `<contact words> <last>`: the contact may be several words, the last word is the value. */
function splitLast(args: readonly string[]): { contact: string; last: string } | null {
  const last = args[args.length - 1];
  return args.length >= 2 && last !== undefined ? { contact: args.slice(0, -1).join(' '), last } : null;
}

async function status(call: Call): Promise<HandlerResult> {
  return call.services.admin.status();
}

async function contacts(call: Call): Promise<HandlerResult> {
  const all = call.services.admin.contacts();
  if (!all.length) return 'No contacts yet.';
  const line = (contact: ContactSummary): string => `${contact.name || 'Unnamed'} ${contact.contactId.split('@')[0]} - ${contact.enabled ? 'on' : 'off'}, ${contact.role}`;
  const more = all.length > MAX_CONTACTS_LISTED ? `\n+${all.length - MAX_CONTACTS_LISTED} more` : '';
  return `${all.slice(0, MAX_CONTACTS_LISTED).map(line).join('\n')}${more}\nChange one with /enable, /disable or /policy.`;
}

async function enable(call: Call): Promise<HandlerResult> {
  if (!call.args.length) return usage();
  const who = resolve(call, call.args.join(' '));
  if (!who.ok) return who.reason;
  const result = await call.services.admin.enable(who.value);
  return result.ok ? `Enabled ${result.value.name} as ${result.value.role}. Change it with /policy <contact> <role>.` : result.reason;
}

async function disable(call: Call): Promise<HandlerResult> {
  if (!call.args.length) return usage();
  const who = resolve(call, call.args.join(' '));
  if (!who.ok) return who.reason;
  const label = contactLabel(call.services.admin, who.value);
  offer(call, {
    kind: 'confirm', needs: 'admin',
    run: async () => {
      const result = await call.services.admin.disable(who.value);
      return result.ok ? `Disabled ${result.value.name}. Turn them back on with /enable ${result.value.name}.` : result.reason;
    },
  });
  return `Disable ${label}? Reply yes to confirm.`;
}

async function policy(call: Call): Promise<HandlerResult> {
  const parts = splitLast(call.args);
  if (!parts) return usage();
  const word = parts.last.toLowerCase();
  const admin = call.services.admin;
  if (word === 'on' || word === 'off') {
    const split = splitLast(parts.contact.split(' '));
    if (!split) return usage();
    const capability = split.last.toLowerCase();
    if (!isCapability(capability)) return `Unknown capability "${split.last}". Known: ${CAPABILITIES.join(', ')}.`;
    if (OWNER_ONLY_CAPABILITIES.includes(capability)) return `${capability} is never granted to a contact.`;
    const who = resolve(call, split.contact);
    if (!who.ok) return who.reason;
    const allowed = word === 'on';
    offer(call, {
      kind: 'confirm', needs: 'admin',
      run: async () => {
        const result = await admin.setCapability(who.value, capability, allowed);
        return result.ok ? `${capability} is now ${allowed ? 'on' : 'off'} for ${result.value.name}. Send /contacts to review.` : result.reason;
      },
    });
    return `Turn ${capability} ${word} for ${contactLabel(admin, who.value)}? Reply yes to confirm.`;
  }
  const who = resolve(call, parts.contact);
  if (!who.ok) return who.reason;
  offer(call, {
    kind: 'confirm', needs: 'admin',
    run: async () => {
      const result = await admin.setRole(who.value, word);
      return result.ok ? `${result.value.name} is now ${result.value.role}. Send /contacts to review.` : result.reason;
    },
  });
  return `Set the role of ${contactLabel(admin, who.value)} to ${word}? Reply yes to confirm.`;
}

async function quota(call: Call): Promise<HandlerResult> {
  const parts = splitLast(call.args);
  if (!parts || !/^\d{1,4}$/.test(parts.last) || Number(parts.last) > MAX_QUOTA) return usage();
  const who = resolve(call, parts.contact);
  if (!who.ok) return who.reason;
  const result = await call.services.admin.setQuota(who.value, Number(parts.last));
  return result.ok ? `${result.value.name} may now keep ${Number(parts.last)} active projects.` : result.reason;
}

async function ttl(call: Call): Promise<HandlerResult> {
  const parts = splitLast(call.args);
  if (!parts) return usage();
  let minutes: number | null;
  try {
    minutes = parseConversationTtl(parts.last);
  } catch (error) {
    return error instanceof Error ? error.message : 'Enter a lifetime like 90m, 12h, 3d or never.';
  }
  const who = resolve(call, parts.contact);
  if (!who.ok) return who.reason;
  const result = await call.services.admin.setTtl(who.value, minutes);
  return result.ok ? `Chats of ${result.value.name} now last ${formatConversationTtl(minutes)}.` : result.reason;
}

const ADMIN = ['admin'] as const;

export const adminCommands: readonly CommandSpec[] = [
  { name: 'status', aliases: [], needs: ADMIN, synopsis: '/status', summary: 'show warelay status', usage: [{ key: '', text: '/status' }], examples: [{ text: '/status' }], handler: status },
  { name: 'contacts', aliases: [], needs: ADMIN, synopsis: '/contacts', summary: 'list contacts and roles', usage: [{ key: '', text: '/contacts' }], examples: [{ text: '/contacts' }], handler: contacts },
  { name: 'enable', aliases: [], needs: ADMIN, synopsis: '/enable <contact>', summary: 'let a contact use warelay', usage: [{ key: '', text: '/enable <contact>' }], examples: [{ text: '/enable Alice' }], handler: enable },
  { name: 'disable', aliases: [], needs: ADMIN, synopsis: '/disable <contact>', summary: 'stop answering a contact', usage: [{ key: '', text: '/disable <contact>' }], examples: [{ text: '/disable Alice' }], handler: disable },
  {
    name: 'policy', aliases: [], needs: ADMIN, synopsis: '/policy <contact> <role>', summary: 'set a role or one capability',
    usage: [{ key: '', text: '/policy <contact> <role>\n/policy <contact> <capability> on|off' }],
    examples: [{ text: '/policy Alice trusted' }], handler: policy,
  },
  { name: 'quota', aliases: [], needs: ADMIN, synopsis: '/quota <contact> <n>', summary: 'set the active project limit', usage: [{ key: '', text: '/quota <contact> <n>' }], examples: [{ text: '/quota Alice 8' }], handler: quota },
  { name: 'ttl', aliases: [], needs: ADMIN, synopsis: '/ttl <contact> <duration>', summary: 'set how long a chat lasts', usage: [{ key: '', text: '/ttl <contact> <duration>' }], examples: [{ text: '/ttl Alice 12h' }], handler: ttl },
];
