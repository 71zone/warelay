import type { ModelView } from '../ports.js';
import { formatClock } from '../providers.js';
import { offer } from './support.js';
import type { Call, CommandSpec, HandlerResult } from './types.js';

function modelLine(view: ModelView, now: number): string {
  const current = view.current ? ' (current)' : '';
  const paused = view.limitedUntil !== null ? `, paused until ${formatClock(view.limitedUntil, now)}` : '';
  return `[${view.n}] ${view.name}${current}${paused}`;
}

function listReply(call: Call): string {
  const views = call.services.models.list(call.ctx.contact);
  if (!views.length) return 'No assistants are enabled.';
  offer(call, { kind: 'pick', command: 'model' });
  return `${views.map(view => modelLine(view, call.ctx.now)).join('\n')}\nSwitch with /model <n>.`;
}

async function model(call: Call): Promise<HandlerResult> {
  if (!call.args.length) return listReply(call);
  const result = await call.services.models.choose(call.ctx.contact, call.args.join(' '));
  if (!result.ok) return listReply(call);
  const { model: chosen, changed } = result.value;
  if (!changed) return `Already using **${chosen.name}**. Nothing changed.`;
  return `Now using **${chosen.name}**. Your next message goes to ${chosen.name}.`;
}

export const modelCommand: CommandSpec = {
  name: 'model',
  aliases: ['m'],
  needs: ['model.choose'],
  synopsis: '/model [name]',
  summary: 'choose your assistant',
  usage: [{ key: '', text: '/model [n|name]' }],
  examples: [{ text: '/model claude' }],
  handler: model,
};
