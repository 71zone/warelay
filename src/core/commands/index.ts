import type { CommandContext, CommandOutcome, CommandServices } from '../ports.js';
import { editDistance, typoLimit } from './distance.js';
import { HELP_FLAGS } from './help.js';
import { menuKey, MENU_TTL_MS, MenuStore, type Pending } from './menu.js';
import { formatReply } from './format.js';
import { COMMANDS } from './table.js';
import type { Call, CommandSpec } from './types.js';
import { findSpec, helpText, isAllowed, NOT_AVAILABLE, usageReply } from './usage.js';

export { COMMANDS, MENU_TTL_MS, MenuStore };
export type { CommandSpec };

const MAX_HINTS = 4;
const LETTERS = ['A', 'B', 'C', 'D'];
type Base = Omit<Call, 'args'>;

function reply(text: string): CommandOutcome {
  return { kind: 'reply', text: formatReply(text, COMMANDS) };
}

/** The conversation that produced the warelay reply this message quotes, when the contact may address it. */
export function quotedConversation(ctx: Pick<CommandContext, 'contact' | 'ownerChat' | 'quotedReplyId'>, services: Pick<CommandServices, 'policy' | 'conversations'>): number | undefined {
  if (!ctx.quotedReplyId || !services.policy.can(ctx.contact, 'conversation.switch', ctx.ownerChat)) return undefined;
  return services.conversations.fromReply(ctx.contact, ctx.quotedReplyId)?.n;
}

/** Plain text goes to the assistant; a quoted warelay reply routes it to the conversation that produced that reply. */
function forward(ctx: CommandContext, services: CommandServices): CommandOutcome {
  const conversation = quotedConversation(ctx, services);
  return conversation === undefined ? { kind: 'forward' } : { kind: 'forward', conversation };
}

/** Gate, honour `-h`, then run. The capability check happens here for every route in: typed, hinted or picked. */
async function run(spec: CommandSpec, base: Base, args: string[]): Promise<string> {
  if (!isAllowed(spec.needs, base.can)) return NOT_AVAILABLE;
  if (!spec.selfHelp && args.some(word => HELP_FLAGS.includes(word.toLowerCase()))) return helpText(spec, base.can);
  const result = await spec.handler({ ...base, args });
  return typeof result === 'string' ? result : usageReply(spec, base.can, result.usage);
}

/** The reply to a menu answer or confirmation, or null when the message does not answer the pending menu. */
async function answer(pending: Pending, text: string, base: Base): Promise<string | null> {
  switch (pending.kind) {
    case 'hint': {
      const index = /^[a-d]$/i.test(text) ? LETTERS.indexOf(text.toUpperCase()) : -1;
      const spec = findSpec(COMMANDS, pending.commands[index] ?? '');
      return spec ? run(spec, base, pending.args) : null;
    }
    case 'pick': {
      const spec = findSpec(COMMANDS, pending.command);
      return spec && /^\d{1,9}$/.test(text) ? run(spec, base, [text]) : null;
    }
    case 'confirm':
      if (text.toLowerCase() !== 'yes') return null;
      return base.can(pending.needs) ? pending.run() : NOT_AVAILABLE;
  }
}

/** Allowed commands within typo distance of `word`, closest first, at most four. */
function nearMisses(word: string, base: Base): CommandSpec[] {
  const limit = typoLimit(word);
  return COMMANDS
    .filter(spec => isAllowed(spec.needs, base.can))
    .map(spec => ({ spec, distance: editDistance(word, spec.name) }))
    .filter(entry => entry.distance <= limit)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_HINTS)
    .map(entry => entry.spec);
}

function hintText(hints: readonly CommandSpec[]): string {
  const lines = hints.map((spec, index) => `[${LETTERS[index]}] /${spec.name}`);
  return `Did you mean:\n${lines.join('\n')}\nReply with a letter within ${MENU_TTL_MS / 60_000} minutes to run it.`;
}

/**
 * Decides what to do with an incoming message: answer it as a command, or forward it. Policy is the only gate.
 * Every message first consumes the sender's pending menu, so an answer is valid only as the very next message.
 */
export async function handleCommand(ctx: CommandContext, services: CommandServices, menus: MenuStore): Promise<CommandOutcome> {
  const text = ctx.text.trim();
  const key = menuKey(ctx);
  const pending = menus.take(key, ctx.now);
  const base: Base = { ctx, services, menus, commands: COMMANDS, can: capability => services.policy.can(ctx.contact, capability, ctx.ownerChat) };
  if (pending) {
    const answered = await answer(pending, text, base);
    if (answered !== null) return reply(answered);
  }
  if (!text.startsWith('/')) return forward(ctx, services);
  const [first = '', ...args] = text.split(/\s+/);
  const word = first.slice(1).toLowerCase();
  if (!word) return forward(ctx, services);
  const spec = findSpec(COMMANDS, word);
  if (spec) return reply(await run(spec, base, args));
  const hints = nearMisses(word, base);
  if (!hints.length) return forward(ctx, services);
  menus.set(key, { kind: 'hint', commands: hints.map(hint => hint.name), args }, ctx.now);
  return reply(hintText(hints));
}
