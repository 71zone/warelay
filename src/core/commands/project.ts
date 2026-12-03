import type { ContactId, ProjectView } from '../ports.js';
import { contactLabel, matchName, numberOf, offer, usage } from './support.js';
import { NOT_AVAILABLE } from './usage.js';
import type { Call, CommandSpec, HandlerResult } from './types.js';

/** Words that start a `/project` subcommand, so they can never name a project. */
export const RESERVED_PROJECT_WORDS: readonly string[] = ['new', 'none', 'rename', 'retire', 'restore', 'retry', 'all', 'link', 'assign', 'unassign'];
const MAX_NAME_LENGTH = 60;
const MAX_LISTED_ALL = 25;

function nameProblem(name: string): string | null {
  if (RESERVED_PROJECT_WORDS.includes(name.toLowerCase())) return `"${name}" is reserved and cannot be a project name. Choose another name.`;
  if (/^\d+$/.test(name)) return 'A project name cannot be only a number. Choose another name.';
  if (name.length > MAX_NAME_LENGTH) return `A project name can have at most ${MAX_NAME_LENGTH} characters.`;
  return null;
}

/** Owner mode (any project) when the contact holds `project.manage` in the control chat; self mode (own projects) with `project.create`. */
function manageMode(call: Call): 'owner' | 'self' | null {
  if (call.can('project.manage')) return 'owner';
  return call.can('project.create') ? 'self' : null;
}

function visibleProjects(call: Call, asOwner: boolean): ProjectView[] {
  return call.services.projects.list(call.ctx.contact, asOwner ? { all: true } : undefined);
}

type Resolved = { n: number } | { reply: string };

/** A project by its stable number, or by name when exactly one project of the right state matches. */
function resolveTarget(call: Call, query: string, state: 'active' | 'retired', asOwner: boolean): Resolved {
  const number = numberOf(query);
  if (number !== null) return { n: number };
  const pool = visibleProjects(call, asOwner).filter(view => view.retired === (state === 'retired'));
  const match = matchName(pool, query, view => view.name);
  if (match.kind === 'one') return { n: match.item.n };
  if (match.kind === 'many') return { reply: `More than one project matches "${query}". Use its number.` };
  return { reply: state === 'retired' && !asOwner ? 'Use the project number, for example /project restore 2.' : `No project called "${query}". Send /projects to see them.` };
}

function projectLine(view: ProjectView): string {
  const missing = view.missing.length ? ` - missing ${view.missing.join(', ')}` : '';
  return `[${view.n}] ${view.name}${view.current ? ' (current)' : ''}${missing}`;
}

function showProjects(call: Call): HandlerResult {
  const views = visibleProjects(call, false).filter(view => !view.retired);
  if (!views.length) return call.can('project.create') ? 'No projects yet. Create one with /project new <name>.' : 'No projects yet.';
  const retry = views.some(view => view.missing.length) && call.can('project.create');
  const canSwitch = call.can('project.switch');
  if (canSwitch) offer(call, { kind: 'pick', command: 'project' });
  const next = canSwitch ? 'Reply with a number to switch, or /project none.' : 'Send /help project for more.';
  return `${views.map(projectLine).join('\n')}\n${retry ? 'Finish a missing one with /project retry <n>. ' : ''}${next}`;
}

function showAllProjects(call: Call): HandlerResult {
  if (!call.can('project.manage')) return NOT_AVAILABLE;
  const views = visibleProjects(call, true);
  if (!views.length) return 'No projects yet. Create one with /project new <name>.';
  const lines = views.slice(0, MAX_LISTED_ALL).map(view => {
    const owner = view.owner === null ? 'owner' : contactLabel(call.services.admin, view.owner);
    return `[${view.n}] ${view.name} - ${owner}${view.retired ? ', retired' : ''}${view.missing.length ? `, missing ${view.missing.join(', ')}` : ''}`;
  });
  const more = views.length > MAX_LISTED_ALL ? `\n+${views.length - MAX_LISTED_ALL} more` : '';
  return `${lines.join('\n')}${more}\nManage one with /project retire <n> or /project assign <n> <contact>.`;
}

async function projectsCommand(call: Call): Promise<HandlerResult> {
  if (!call.args.length) return showProjects(call);
  if (call.args.length === 1 && call.args[0]?.toLowerCase() === 'all') return showAllProjects(call);
  return usage();
}

async function switchProject(call: Call, query: string | null): Promise<HandlerResult> {
  if (!call.can('project.switch')) return NOT_AVAILABLE;
  if (query === null) {
    const result = await call.services.projects.use(call.ctx.contact, null);
    return result.ok ? 'No default project. New chats start outside any project. Send /projects to pick one.' : result.reason;
  }
  const target = resolveTarget(call, query, 'active', false);
  if ('reply' in target) return target.reply;
  const result = await call.services.projects.use(call.ctx.contact, target.n);
  if (!result.ok) return result.reason;
  return `Switched to project "${result.value?.name ?? target.n}". A new chat is open in it. Send /chats to see your chats.`;
}

async function createProject(call: Call, words: string[]): Promise<HandlerResult> {
  const manage = call.can('project.manage');
  if (!manage && !call.can('project.create')) return NOT_AVAILABLE;
  if (!words.length) return usage('new');
  let nameWords = words;
  let forContact: ContactId | undefined;
  const last = words[words.length - 1];
  if (manage && words.length > 1 && last !== undefined) {
    const found = call.services.admin.resolveContact(last);
    if (found.ok) { forContact = found.value; nameWords = words.slice(0, -1); }
  }
  const name = nameWords.join(' ');
  const problem = nameProblem(name);
  if (problem) return problem;
  const result = await call.services.projects.create(call.ctx.contact, name, forContact);
  if (!result.ok) return result.reason;
  const view = result.value;
  let switched = false;
  if (!forContact && !call.ctx.ownerChat && call.can('project.switch')) {
    switched = view.current || (await call.services.projects.use(call.ctx.contact, view.n)).ok;
  }
  const head = `Created project "${view.name}" (${view.n})${forContact ? ` for ${contactLabel(call.services.admin, forContact)}` : ''}${switched ? ' and switched to it' : ''}.`;
  if (view.missing.length) return `${head} Could not set up ${view.missing.join(', ')}. Send /project retry ${view.n} to finish.`;
  return `${head} ${forContact ? 'Send /projects all to see it.' : 'Send /new to start a chat in it.'}`;
}

async function renameProject(call: Call, words: string[]): Promise<HandlerResult> {
  const mode = manageMode(call);
  if (!mode) return NOT_AVAILABLE;
  const [query, ...nameWords] = words;
  if (query === undefined || !nameWords.length) return usage('rename');
  const name = nameWords.join(' ');
  const problem = nameProblem(name);
  if (problem) return problem;
  const target = resolveTarget(call, query, 'active', mode === 'owner');
  if ('reply' in target) return target.reply;
  const result = await call.services.projects.rename(call.ctx.contact, target.n, name, mode === 'owner');
  return result.ok ? `Renamed project ${result.value.n} to "${result.value.name}". Send /projects to see them.` : result.reason;
}

async function retireOrRestore(call: Call, words: string[], action: 'retire' | 'restore'): Promise<HandlerResult> {
  const mode = manageMode(call);
  if (!mode) return NOT_AVAILABLE;
  if (words.length !== 1 || words[0] === undefined) return usage(action);
  const target = resolveTarget(call, words[0], action === 'retire' ? 'active' : 'retired', mode === 'owner');
  if ('reply' in target) return target.reply;
  const projects = call.services.projects;
  const result = await (action === 'retire' ? projects.retire(call.ctx.contact, target.n, mode === 'owner') : projects.restore(call.ctx.contact, target.n, mode === 'owner'));
  if (!result.ok) return result.reason;
  return action === 'retire'
    ? `Retired project "${result.value.name}". Restore it with /project restore ${result.value.n}.`
    : `Restored project "${result.value.name}". Switch to it with /project ${result.value.n}.`;
}

async function retryProject(call: Call, words: string[]): Promise<HandlerResult> {
  const mode = manageMode(call);
  if (!mode) return NOT_AVAILABLE;
  if (words.length > 1) return usage('retry');
  let n: number | undefined;
  if (words[0] !== undefined) {
    const target = resolveTarget(call, words[0], 'active', mode === 'owner');
    if ('reply' in target) return target.reply;
    n = target.n;
  }
  const result = await call.services.projects.retry(call.ctx.contact, n, mode === 'owner');
  if (!result.ok) return result.reason;
  const view = result.value;
  return view.missing.length
    ? `Project "${view.name}" still lacks ${view.missing.join(', ')}. Send /project retry ${view.n} again later.`
    : `Project "${view.name}" has every workspace. Send /projects to see them.`;
}

async function linkProject(call: Call, words: string[]): Promise<HandlerResult> {
  if (!call.can('project.manage')) return NOT_AVAILABLE;
  const [query, assistant, link] = words;
  if (words.length !== 3 || query === undefined || assistant === undefined || link === undefined) return usage('link');
  const target = resolveTarget(call, query, 'active', true);
  if ('reply' in target) return target.reply;
  const result = await call.services.projects.link(target.n, assistant.toLowerCase(), link);
  return result.ok ? `Linked project "${result.value.name}" to ${assistant.toLowerCase()}. Send /projects all to check.` : result.reason;
}

async function assignProject(call: Call, words: string[]): Promise<HandlerResult> {
  if (!call.can('project.manage')) return NOT_AVAILABLE;
  const [query, ...who] = words;
  if (query === undefined || !who.length) return usage('assign');
  const target = resolveTarget(call, query, 'active', true);
  if ('reply' in target) return target.reply;
  const contact = call.services.admin.resolveContact(who.join(' '));
  if (!contact.ok) return contact.reason;
  const result = await call.services.projects.assign(target.n, contact.value);
  return result.ok ? `Project "${result.value.name}" now belongs to ${contactLabel(call.services.admin, contact.value)} and is their default.` : result.reason;
}

async function unassignProject(call: Call, words: string[]): Promise<HandlerResult> {
  if (!call.can('project.manage')) return NOT_AVAILABLE;
  if (!words.length) return usage('unassign');
  const contact = call.services.admin.resolveContact(words.join(' '));
  if (!contact.ok) return contact.reason;
  const result = await call.services.projects.unassign(contact.value);
  return result.ok ? `Cleared the default project of ${contactLabel(call.services.admin, contact.value)}. Ownership is unchanged.` : result.reason;
}

async function projectCommand(call: Call): Promise<HandlerResult> {
  const [first, ...words] = call.args;
  switch (first?.toLowerCase()) {
    case undefined: return showProjects(call);
    case 'all': return showAllProjects(call);
    case 'none': return words.length ? usage('none') : switchProject(call, null);
    case 'new': return createProject(call, words);
    case 'rename': return renameProject(call, words);
    case 'retire': return retireOrRestore(call, words, 'retire');
    case 'restore': return retireOrRestore(call, words, 'restore');
    case 'retry': return retryProject(call, words);
    case 'link': return linkProject(call, words);
    case 'assign': return assignProject(call, words);
    case 'unassign': return unassignProject(call, words);
    default: return switchProject(call, call.args.join(' '));
  }
}

const MANAGE = ['project.create', 'project.manage'] as const;

export const projectCommands: readonly CommandSpec[] = [
  {
    name: 'projects', aliases: [], needs: ['project.list', 'project.switch', 'project.manage'], synopsis: '/projects', summary: 'list your projects',
    usage: [
      { key: '', text: '/projects' },
      { key: 'all', text: '/projects all', needs: ['project.manage'] },
    ],
    examples: [{ text: '/projects' }], handler: projectsCommand,
  },
  {
    name: 'project', aliases: ['p'], needs: ['project.switch', 'project.create', 'project.manage'], synopsis: '/project <n|new|none|...>', summary: 'switch, create or manage projects',
    usage: [
      { key: 'switch', text: '/project <n|name>', needs: ['project.switch'] },
      { key: 'none', text: '/project none', needs: ['project.switch'] },
      { key: 'new', text: can => can('project.manage') ? '/project new <name> [contact]' : '/project new <name>', needs: MANAGE },
      { key: 'rename', text: '/project rename <n> <name>', needs: MANAGE },
      { key: 'retire', text: '/project retire <n>', needs: MANAGE },
      { key: 'restore', text: '/project restore <n>', needs: MANAGE },
      { key: 'retry', text: '/project retry [n]', needs: MANAGE },
      { key: 'link', text: '/project link <n> <assistant> <link>', needs: ['project.manage'] },
      { key: 'assign', text: '/project assign <n> <contact>', needs: ['project.manage'] },
      { key: 'unassign', text: '/project unassign <contact>', needs: ['project.manage'] },
    ],
    examples: [
      { text: '/project new Website', needs: ['project.create'] },
      { text: '/project 2', needs: ['project.switch'] },
      { text: '/project link 1 chatgpt https://chatgpt.com/g/g-p-...', needs: ['project.manage'] },
    ],
    handler: projectCommand,
  },
];
