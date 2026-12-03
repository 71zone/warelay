import { commandList, findSpec, helpText, isAllowed, NOT_AVAILABLE } from './usage.js';
import type { Call, CommandSpec, HandlerResult } from './types.js';

export const HELP_FLAGS: readonly string[] = ['-h', '--help'];

/** `/help` shows only what this contact may use; `/help <command>` shows usage and never runs the command. */
async function help(call: Call): Promise<HandlerResult> {
  const words = call.args.filter(word => !HELP_FLAGS.includes(word.toLowerCase()));
  const target = words[0]?.replace(/^\//, '');
  if (!target) {
    const self = call.commands.find(spec => spec.name === 'help');
    return call.args.length && self ? helpText(self, call.can) : commandList(call.commands, call.can);
  }
  const spec = findSpec(call.commands, target);
  if (!spec) return `No command "/${target.toLowerCase()}". Send /help for the list.`;
  if (!isAllowed(spec.needs, call.can)) return NOT_AVAILABLE;
  return helpText(spec, call.can);
}

export const helpCommand: CommandSpec = {
  name: 'help', aliases: [], needs: null, synopsis: '/help [command]', summary: 'list commands or show one',
  usage: [{ key: '', text: '/help [command]' }], examples: [{ text: '/help switch' }], selfHelp: true, handler: help,
};
