import type { Capability } from '../ports.js';
import type { Can, CommandSpec } from './types.js';

export const NOT_AVAILABLE = 'Not available to you.';

export function isAllowed(needs: readonly Capability[] | null | undefined, can: Can): boolean {
  return !needs || needs.some(can);
}

export function findSpec(table: readonly CommandSpec[], word: string): CommandSpec | undefined {
  const name = word.toLowerCase();
  return table.find(spec => spec.name === name || spec.aliases.includes(name));
}

/** The usage lines this contact may see: lines it lacks the capability for are never revealed. */
function usageLines(spec: CommandSpec, can: Can, key: string | null): string[] {
  const allowed = spec.usage.filter(variant => isAllowed(variant.needs ?? spec.needs, can));
  const chosen = key === null ? allowed : allowed.filter(variant => variant.key === key);
  return (chosen.length ? chosen : allowed).map(variant => typeof variant.text === 'string' ? variant.text : variant.text(can));
}

/** The short reply for a wrong or missing argument. */
export function usageReply(spec: CommandSpec, can: Can, key: string | null): string {
  const lines = usageLines(spec, can, key);
  return lines.length === 1 ? `Usage: ${lines[0]}` : `Usage:\n${lines.join('\n')}`;
}

/** `/help <command>`: usage lines, one example, and the alias. */
export function helpText(spec: CommandSpec, can: Can): string {
  const example = spec.examples.find(line => isAllowed(line.needs ?? spec.needs, can));
  const parts = [`**${spec.summary.charAt(0).toUpperCase()}${spec.summary.slice(1)}**`, ...usageLines(spec, can, null)];
  if (example) parts.push(`Example: ${example.text}`);
  if (spec.aliases.length) parts.push(`Short form: ${spec.aliases.map(alias => `/${alias}`).join(' ')}`);
  return parts.join('\n');
}

/** `/help`: one line per command the contact may use. */
export function commandList(table: readonly CommandSpec[], can: Can): string {
  const lines = table.filter(spec => isAllowed(spec.needs, can)).map(spec => `${spec.synopsis} - ${spec.summary}`);
  return `**Commands**\n${lines.join('\n')}\nSend /help <command> for usage.`;
}
