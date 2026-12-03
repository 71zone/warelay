import type { ConversationView } from '../ports.js';
import { ageText, matchName, numberOf, offer, usage } from './support.js';
import type { Call, CommandSpec, HandlerResult } from './types.js';

const MAX_LISTED = 10;

function chatLine(view: ConversationView, now: number): string {
  const project = view.projectName ? ` [${view.projectName}]` : '';
  const state = view.active ? ' (active)' : view.archived ? ' (archived)' : '';
  return `[${view.n}] ${view.title ?? 'Untitled'}${project}${state} - ${ageText(now - view.startedAt)}`;
}

function listing(views: readonly ConversationView[], now: number): string {
  const shown = views.slice(-MAX_LISTED);
  const older = views.length - shown.length;
  return [...shown.map(view => chatLine(view, now)), ...(older > 0 ? [`+${older} older`] : [])].join('\n');
}

type Resolved = { n: number } | { reply: string };

/** A chat by its stable number, or by name when exactly one chat matches. */
function resolveChat(call: Call, query: string): Resolved {
  const number = numberOf(query);
  if (number !== null) return { n: number };
  const match = matchName(call.services.conversations.list(call.ctx.contact), query, view => view.title ?? '');
  if (match.kind === 'one') return { n: match.item.n };
  return { reply: match.kind === 'many' ? `More than one chat matches "${query}". Use its number. Send /chats to see them.` : `No chat called "${query}". Send /chats to see them.` };
}

async function newChat(call: Call): Promise<HandlerResult> {
  const title = call.args.join(' ');
  const result = await call.services.conversations.create(call.ctx.contact, title || undefined);
  if (!result.ok) return result.reason;
  const view = result.value;
  const where = view.projectName ? ` in ${view.projectName}` : '';
  return `Started chat ${view.n}${view.title ? ` "${view.title}"` : ''}${where}. Send /chats to see all.`;
}

async function chats(call: Call): Promise<HandlerResult> {
  const views = call.services.conversations.list(call.ctx.contact);
  if (!views.length) return 'No chats yet. Send /new to start one.';
  const next = call.can('conversation.switch') ? 'Switch with /switch <n>.' : 'Start another with /new.';
  return `${listing(views, call.ctx.now)}\n${next}`;
}

async function switchChat(call: Call): Promise<HandlerResult> {
  if (!call.args.length) {
    const views = call.services.conversations.list(call.ctx.contact);
    if (!views.length) return 'No chats yet. Send /new to start one.';
    offer(call, { kind: 'pick', command: 'switch' });
    return `Switch to which chat? Reply with its number.\n${listing(views, call.ctx.now)}`;
  }
  const target = resolveChat(call, call.args.join(' '));
  if ('reply' in target) return target.reply;
  const result = await call.services.conversations.switchTo(call.ctx.contact, target.n);
  if (!result.ok) return result.reason;
  return `Switched to chat ${result.value.n} "${result.value.title ?? 'Untitled'}". Send /chats to see all.`;
}

async function rename(call: Call): Promise<HandlerResult> {
  const title = call.args.join(' ');
  if (!title) return usage();
  const result = await call.services.conversations.rename(call.ctx.contact, title);
  if (!result.ok) return result.reason;
  return `Renamed chat ${result.value.n} to "${result.value.title ?? title}". Send /chats to see all.`;
}

async function archive(call: Call): Promise<HandlerResult> {
  const views = call.services.conversations.list(call.ctx.contact);
  if (!call.args.length) {
    const open = views.filter(view => !view.archived);
    if (!open.length) return 'No open chats to archive. Send /chats to see all.';
    offer(call, { kind: 'pick', command: 'archive' });
    return `Archive which chat? Reply with its number.\n${listing(open, call.ctx.now)}`;
  }
  const target = resolveChat(call, call.args.join(' '));
  if ('reply' in target) return target.reply;
  const wasActive = views.find(view => view.n === target.n)?.active === true;
  const result = await call.services.conversations.archive(call.ctx.contact, target.n);
  if (!result.ok) return result.reason;
  return `Archived chat ${result.value.n}.${wasActive ? ' Your next message starts a new chat.' : ''} Send /chats to see the rest.`;
}

export const conversationCommands: readonly CommandSpec[] = [
  {
    name: 'new', aliases: [], needs: ['conversation.new'], synopsis: '/new [title]', summary: 'start a new chat',
    usage: [{ key: '', text: '/new [title]' }], examples: [{ text: '/new Trip planning' }], handler: newChat,
  },
  {
    name: 'chats', aliases: ['c'], needs: ['conversation.list'], synopsis: '/chats', summary: 'list your chats',
    usage: [{ key: '', text: '/chats' }], examples: [{ text: '/chats' }], handler: chats,
  },
  {
    name: 'switch', aliases: [], needs: ['conversation.switch'], synopsis: '/switch <n>', summary: 'make a chat active',
    usage: [{ key: '', text: '/switch <n|name>' }], examples: [{ text: '/switch 2' }], handler: switchChat,
  },
  {
    name: 'rename', aliases: [], needs: ['conversation.new'], synopsis: '/rename <title>', summary: 'rename the active chat',
    usage: [{ key: '', text: '/rename <title>' }], examples: [{ text: '/rename Trip planning' }], handler: rename,
  },
  {
    name: 'archive', aliases: [], needs: ['conversation.new'], synopsis: '/archive [n]', summary: 'archive a chat',
    usage: [{ key: '', text: '/archive [n|name]' }], examples: [{ text: '/archive 2' }], handler: archive,
  },
];
