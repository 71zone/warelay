import type { CommandSpec } from './types.js';

/** Words that may follow a command inside one mention (`/project restore 2`, `/policy <contact> on`), so prose after a command is never swallowed. */
const SUBWORDS = ['new', 'none', 'rename', 'retire', 'restore', 'retry', 'all', 'link', 'assign', 'unassign', 'on', 'off', 'on|off'];
const CODE_SPAN = /(`[^`\n]+`)/;
const LABEL = /^(Usage:|Example:|Short form:|Did you mean:)/;
const ITEM = /^\[(?:\d+|[A-D])\]/;
const STATE = /(?<!\*\*)\((?:active|current|archived)\)(?!\*\*)/g;

function escapeForRegExp(word: string): string { return word.replace(/[|\\^$.*+?()[\]{}]/g, '\\$&'); }

/** The pattern of one command mention: `/name` plus any number of subwords, numbers or `<placeholder>` / `[optional]` arguments. */
function mentionPattern(table: readonly CommandSpec[]): RegExp {
  const names = table.flatMap(spec => [spec.name, ...spec.aliases]).sort((a, b) => b.length - a.length).map(escapeForRegExp);
  const words = [...table.map(spec => spec.name), ...SUBWORDS].sort((a, b) => b.length - a.length).map(escapeForRegExp);
  return new RegExp(`(?<![\\w/\`])\\/(?:${names.join('|')})(?![\\w])(?: (?:${words.join('|')}|\\d+|<[^>\\n]+>|\\[[^\\]\\n]+\\]))*`, 'g');
}

/**
 * Marks up a command reply as Markdown: command mentions in code spans, list numbers and menu letters, labels and states in bold. The WhatsApp renderer
 * turns that into WhatsApp formatting. Text already in a code span is left alone, so applying it twice changes nothing.
 */
export function formatReply(text: string, table: readonly CommandSpec[]): string {
  const mention = mentionPattern(table);
  return text.split('\n').map(line => {
    const marked = line.replace(LABEL, '**$1**').replace(ITEM, item => `**${item}**`).replace(STATE, state => `**${state}**`);
    return marked.split(CODE_SPAN).map((part, index) => index % 2 === 1 ? part : part.replace(mention, found => `\`${found}\``)).join('');
  }).join('\n');
}
