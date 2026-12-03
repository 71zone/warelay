import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, handleCommand, MenuStore } from '../src/core/commands/index.js';
import { formatReply } from '../src/core/commands/format.js';
import {
  CAPABILITIES, OWNER_ONLY_CAPABILITIES,
  type Capability, type CommandContext, type CommandOutcome, type CommandServices,
  type ContactId, type ContactSummary, type ConversationView, type ModelView, type Outcome, type ProjectView,
} from '../src/core/ports.js';

const guest = 'guest@s.whatsapp.net';
const member = 'member@s.whatsapp.net';
const trusted = 'trusted@s.whatsapp.net';
const boss = 'boss@s.whatsapp.net';
const other = 'other@s.whatsapp.net';
const ROLES: Record<string, readonly Capability[]> = {
  [guest]: ['chat', 'media', 'model.choose'],
  [member]: ['chat', 'media', 'model.choose', 'conversation.new', 'conversation.list', 'conversation.switch'],
  [trusted]: ['chat', 'media', 'model.choose', 'conversation.new', 'conversation.list', 'conversation.switch', 'project.list', 'project.create', 'project.switch', 'status'],
  [boss]: CAPABILITIES,
};
const T0 = 1_000_000;
const MINUTE = 60_000;

function ok<T>(value: T): Outcome<T> { return { ok: true, value }; }
function fail<T>(reason: string): Outcome<T> { return { ok: false, reason }; }

function chat(n: number, title: string | null, active = false): ConversationView {
  return { n, title, startedAt: T0 - n * MINUTE, active, archived: false, projectName: null };
}
function project(n: number, name: string, owner: ContactId | null = trusted): ProjectView {
  return { n, name, owner, retired: false, current: false, linked: ['chatgpt'], missing: [] };
}

interface Fixture { services: CommandServices; calls: string[]; menus: MenuStore; send(text: string, options?: Partial<CommandContext>): Promise<CommandOutcome> }

function fixture(): Fixture {
  const calls: string[] = [];
  const chats: ConversationView[] = [chat(1, 'Trip', true), chat(2, 'Taxes'), chat(3, 'Travel notes')];
  const projects: ProjectView[] = [project(1, 'Website'), project(2, 'Blog'), project(3, 'Other secret', other)];
  const contacts: ContactSummary[] = [
    { contactId: guest, name: 'Gus', enabled: true, role: 'guest' },
    { contactId: trusted, name: 'Tess', enabled: true, role: 'trusted' },
  ];
  let currentModel = 'chatgpt';
  const modelCatalog = (now = T0): ModelView[] => [
    { n: 1, id: 'chatgpt', name: 'ChatGPT', current: currentModel === 'chatgpt', limitedUntil: now + 30 * MINUTE },
    { n: 2, id: 'claude', name: 'Claude', current: currentModel === 'claude', limitedUntil: null },
    { n: 3, id: 'gemini', name: 'Gemini', current: currentModel === 'gemini', limitedUntil: null },
  ];
  const find = (n: number): ConversationView | undefined => chats.find(view => view.n === n);
  const services: CommandServices = {
    policy: {
      can: (contact, capability, ownerChat = false) => (!OWNER_ONLY_CAPABILITIES.includes(capability) || ownerChat) && (ROLES[contact] ?? []).includes(capability),
      projectQuota: () => 5,
      projectCreationsPerHour: () => 5,
    },
    conversations: {
      list: () => chats,
      create: async (_contact, title) => { calls.push(`conv.create ${title ?? ''}`); return ok(chat(4, title ?? null, true)); },
      switchTo: async (_contact, n) => { calls.push(`conv.switch ${n}`); const view = find(n); return view ? ok(view) : fail(`No chat ${n}.`); },
      rename: async (_contact, title) => { calls.push(`conv.rename ${title}`); return ok(chat(1, title, true)); },
      archive: async (_contact, n) => { calls.push(`conv.archive ${n}`); const view = n === undefined ? undefined : find(n); return view ? ok(view) : fail('No such chat.'); },
      fromReply: (_contact, id) => (id === 'reply-2' ? chat(2, 'Taxes') : null),
    },
    projects: {
      list: (contact, options) => projects.filter(view => options?.all || view.owner === contact),
      current: () => null,
      create: async (contact, name, forContact) => { calls.push(`proj.create ${name} ${forContact ?? ''}`.trim()); return ok(project(9, name, forContact ?? contact)); },
      use: async (_contact, n) => { calls.push(`proj.use ${n}`); return ok(n === null ? null : projects.find(view => view.n === n) ?? null); },
      rename: async (_contact, n, name, asOwner) => { calls.push(`proj.rename ${n} ${name} ${asOwner}`); return ok(project(n, name)); },
      retire: async (_contact, n, asOwner) => { calls.push(`proj.retire ${n} ${asOwner}`); return ok(project(n, 'Gone')); },
      restore: async (_contact, n) => { calls.push(`proj.restore ${n}`); return ok(project(n, 'Back')); },
      retry: async (_contact, n) => { calls.push(`proj.retry ${n}`); return ok(project(n ?? 1, 'Retried')); },
      link: async (n, provider, link) => { calls.push(`proj.link ${n} ${provider} ${link}`); return ok(project(n, 'Linked')); },
      assign: async (n, contact) => { calls.push(`proj.assign ${n} ${contact}`); return ok(project(n, 'Assigned')); },
      unassign: async contact => { calls.push(`proj.unassign ${contact}`); return ok(null); },
    },
    admin: {
      status: () => 'all good',
      contacts: () => contacts,
      enable: async contact => { calls.push(`admin.enable ${contact}`); return ok(contacts[0]!); },
      disable: async contact => { calls.push(`admin.disable ${contact}`); return ok(contacts[0]!); },
      setRole: async (contact, role) => { calls.push(`admin.role ${contact} ${role}`); return ok(contacts[0]!); },
      setCapability: async (contact, capability, allowed) => { calls.push(`admin.cap ${contact} ${capability} ${allowed}`); return ok(contacts[0]!); },
      setQuota: async (contact, quota) => { calls.push(`admin.quota ${contact} ${quota}`); return ok(contacts[0]!); },
      setTtl: async (contact, minutes) => { calls.push(`admin.ttl ${contact} ${minutes}`); return ok(contacts[0]!); },
      resolveContact: query => {
        const found = contacts.filter(contact => contact.name.toLowerCase() === query.toLowerCase());
        return found.length === 1 && found[0] ? ok(found[0].contactId) : fail(`No contact "${query}".`);
      },
    },
    models: {
      list: () => modelCatalog(),
      choose: async (_contact, query) => {
        calls.push(`model.choose ${query}`);
        const trimmed = query.trim().toLowerCase();
        const found = modelCatalog().find(item => String(item.n) === trimmed || item.id === trimmed || item.name.toLowerCase() === trimmed);
        if (!found) return fail('Unknown or disabled assistant.');
        const changed = !found.current;
        currentModel = found.id;
        return ok({ model: { ...found, current: true }, changed });
      },
    },
  };
  const menus = new MenuStore();
  let clock = T0;
  const fixtureValue: Fixture = {
    services, calls, menus,
    send: (text, options = {}) => handleCommand({ contact: trusted, ownerChat: false, text, now: clock += 1000, ...options }, services, menus),
  };
  return fixtureValue;
}

const FORWARD: CommandOutcome = { kind: 'forward' };
function replyText(outcome: CommandOutcome): string {
  assert.equal(outcome.kind, 'reply', `expected a reply, got ${JSON.stringify(outcome)}`);
  return outcome.kind === 'reply' ? outcome.text.replace(/\*\*|`/g, '') : '';
}
const asBoss = { contact: boss, ownerChat: true };

test('a command the contact lacks is denied without revealing which role allows it, and never forwarded', async () => {
  const { send, calls } = fixture();
  assert.equal(replyText(await send('/switch 2', { contact: guest })), 'Not available to you.');
  assert.equal(replyText(await send('/new Trip', { contact: guest })), 'Not available to you.');
  assert.equal(replyText(await send('/project new X', { contact: member })), 'Not available to you.');
  assert.deepEqual(calls, []);
});

test('a contact can never run an owner command, even one holding the owner role in an ordinary chat', async () => {
  const { send, calls } = fixture();
  for (const contact of [trusted, boss]) {
    for (const text of ['/status', '/contacts', '/disable Gus', '/policy Gus trusted', '/quota Gus 9', '/ttl Gus 1h', '/enable Gus', '/projects all',
      '/project link 1 chatgpt https://x', '/project assign 1 Gus', '/project unassign Gus']) {
      assert.equal(replyText(await send(text, { contact })), 'Not available to you.', `${contact} ${text}`);
    }
  }
  assert.deepEqual(calls, []);
});

test('help hides commands and subcommands the contact lacks, including when asked by name', async () => {
  const { send } = fixture();
  const listing = replyText(await send('/help'));
  assert.match(listing, /\/switch/);
  assert.match(listing, /\/projects/);
  assert.doesNotMatch(listing, /\/status|\/disable|\/policy|\/contacts/);
  assert.equal(replyText(await send('/help status')), 'Not available to you.');
  assert.equal(replyText(await send('/help disable')), 'Not available to you.');
  const project = replyText(await send('/help project'));
  assert.doesNotMatch(project, /link|assign|\[contact\]/);
  assert.match(project, /Example:/);
  assert.match(replyText(await send('/help', { contact: guest })), /^Commands\n\/help/);
  assert.doesNotMatch(replyText(await send('/help', { contact: guest })), /\/switch/);
  const owner = replyText(await send('/help project', asBoss));
  assert.match(owner, /link <n> <assistant> <link>/);
  assert.match(owner, /new <name> \[contact\]/);
});

test('hint menu answers run once with the typo arguments; by letter only', async () => {
  const { send, calls } = fixture();
  await send('/swich 2');
  assert.match(replyText(await send('A')), /Switched to chat 2/);
  assert.deepEqual(calls, ['conv.switch 2']);
  assert.deepEqual(await send('a'), FORWARD);
  await send('/swich 3');
  assert.deepEqual(await send('1'), FORWARD);
  assert.deepEqual(calls, ['conv.switch 2']);
});

test('hint menus list at most four allowed commands and never name commands the contact lacks', async () => {
  const { send } = fixture();
  const hint = replyText(await send('/projcts'));
  assert.match(hint, /\[A\] \/projects\n\[B\] \/project/);
  assert.equal((hint.match(/^\[[A-D]\] /gm) ?? []).length <= 4, true);
  assert.deepEqual(await send('/swich 2', { contact: guest }), FORWARD);
  assert.deepEqual(await send('/statu', { contact: trusted }), FORWARD);
});

test('menu answers expire after two minutes and are discarded by any other message', async () => {
  const { send, services, menus, calls } = fixture();
  const ctx = (text: string, now: number): CommandContext => ({ contact: trusted, ownerChat: false, text, now });
  await handleCommand(ctx('/swich 2', T0), services, menus);
  assert.deepEqual(await handleCommand(ctx('a', T0 + 2 * MINUTE + 1), services, menus), FORWARD);
  await handleCommand(ctx('/swich 2', T0), services, menus);
  assert.match(replyText(await handleCommand(ctx('a', T0 + 2 * MINUTE), services, menus)), /Switched/);
  await send('/swich 2');
  assert.deepEqual(await send('thanks'), FORWARD);
  assert.deepEqual(await send('a'), FORWARD);
  await send('/swich 2');
  assert.deepEqual(await send('a b'), FORWARD);
  assert.deepEqual(await send('a'), FORWARD);
  assert.deepEqual(await send('12'), FORWARD);
  assert.deepEqual(calls, ['conv.switch 2']);
});

test('a hint pick that is out of range discards the menu and is handled as text', async () => {
  const { send, calls } = fixture();
  await send('/swich 2');
  assert.deepEqual(await send('4'), FORWARD);
  assert.deepEqual(await send('a'), FORWARD);
  assert.deepEqual(calls, []);
});

test('an ordinary 1 or a is forwarded when no menu is pending', async () => {
  const { send } = fixture();
  assert.deepEqual(await send('1'), FORWARD);
  assert.deepEqual(await send('a'), FORWARD);
  assert.deepEqual(await send('yes'), FORWARD);
});

test('menus are per contact: another contact cannot consume or answer them', async () => {
  const { send, calls } = fixture();
  await send('/swich 2');
  assert.deepEqual(await send('a', { contact: member }), FORWARD);
  assert.match(replyText(await send('a')), /Switched to chat 2/);
  assert.deepEqual(calls, ['conv.switch 2']);
});

test('-h and --help anywhere print usage and never run the command', async () => {
  const { send, calls } = fixture();
  for (const text of ['/new -h', '/new Trip --help', '/switch 2 -h', '/archive 2 --HELP', '/project retire 1 -h', '/project -h new Site', '/rename -h x', '/projects -h']) {
    const text2 = replyText(await send(text));
    assert.match(text2, /\/\w+/, text);
    assert.match(text2, /Example:/, text);
  }
  assert.match(replyText(await send('/disable Gus -h', asBoss)), /Example: \/disable/);
  assert.match(replyText(await send('/help -h')), /\/help \[command\]/);
  assert.match(replyText(await send('/help switch -h')), /\/switch <n\|name>/);
  assert.deepEqual(calls, []);
  assert.equal(replyText(await send('/switch 2 -h', { contact: guest })), 'Not available to you.');
});

test('help for a command prints usage and one example without running it', async () => {
  const { send, calls } = fixture();
  const text = replyText(await send('/help new'));
  assert.match(text, /\/new \[title\]/);
  assert.match(text, /Example: \/new Trip planning/);
  assert.equal(replyText(await send('/help /p')).includes('/project <n|name>'), true);
  assert.match(replyText(await send('/help nope')), /No command "\/nope"/);
  assert.deepEqual(calls, []);
});

test('only a leading /word is a command: other slashes, unknown words and paths are forwarded', async () => {
  const { send, calls } = fixture();
  assert.deepEqual(await send('please run /new now'), FORWARD);
  assert.deepEqual(await send('look at /etc/hosts'), FORWARD);
  assert.deepEqual(await send('/etc/hosts'), FORWARD);
  assert.deepEqual(await send('/zzzzzz do things'), FORWARD);
  assert.deepEqual(await send('/'), FORWARD);
  assert.deepEqual(await send('hello'), FORWARD);
  assert.match(replyText(await send('   /NEW   Big   plan  ')), /Started chat/);
  assert.deepEqual(calls, ['conv.create Big plan']);
});

test('wrong or missing arguments reply the usage line and change nothing', async () => {
  const { send, calls } = fixture();
  assert.equal(replyText(await send('/rename')), 'Usage: /rename <title>');
  assert.equal(replyText(await send('/project rename 2')), 'Usage: /project rename <n> <name>');
  assert.equal(replyText(await send('/project new')), 'Usage: /project new <name>');
  assert.equal(replyText(await send('/project retire')), 'Usage: /project retire <n>');
  assert.equal(replyText(await send('/projects now')).startsWith('Usage: /projects'), true);
  assert.equal(replyText(await send('/quota Gus', asBoss)), 'Usage: /quota <contact> <n>');
  assert.equal(replyText(await send('/project link 1 chatgpt', asBoss)), 'Usage: /project link <n> <assistant> <link>');
  assert.deepEqual(calls, []);
});

test('missing-target commands reply the numbered list and the next number picks it once', async () => {
  const { send, calls } = fixture();
  const list = replyText(await send('/switch'));
  assert.match(list, /\[1\] Trip.*\(active\)/);
  assert.match(list, /\[2\] Taxes/);
  assert.match(replyText(await send('2')), /Switched to chat 2/);
  assert.deepEqual(await send('2'), FORWARD);
  await send('/archive');
  assert.match(replyText(await send('3')), /Archived chat 3/);
  await send('/project');
  assert.match(replyText(await send('2')), /Switched to project "Blog"/);
  assert.deepEqual(calls, ['conv.switch 2', 'conv.archive 3', 'proj.use 2']);
});

test('lists show only the contact projects and a pick of another contact project is the service call, never a name match', async () => {
  const { send, calls } = fixture();
  const list = replyText(await send('/projects'));
  assert.match(list, /\[1\] Website/);
  assert.doesNotMatch(list, /secret/);
  assert.match(replyText(await send('/project Other secret')), /No project called/);
  assert.deepEqual(calls, []);
  assert.match(replyText(await send('/projects all', asBoss)), /\[3\] Other secret - other/);
});

test('names resolve when unambiguous and are refused when ambiguous', async () => {
  const { send, calls } = fixture();
  assert.match(replyText(await send('/switch taxes')), /Switched to chat 2/);
  assert.match(replyText(await send('/switch t')), /More than one chat matches "t"/);
  assert.match(replyText(await send('/switch nothing')), /No chat called "nothing"/);
  assert.match(replyText(await send('/p web')), /Switched to project "Website"/);
  assert.deepEqual(calls, ['conv.switch 2', 'proj.use 1']);
});

test('reserved words and numeric names are refused before the service is called', async () => {
  const { send, calls } = fixture();
  for (const name of ['new', 'None', 'retire', 'ALL', 'link', 'assign', 'unassign', 'rename', 'restore', 'retry']) {
    assert.match(replyText(await send(`/project new ${name}`)), /reserved/, name);
  }
  assert.match(replyText(await send('/project rename 1 none')), /reserved/);
  assert.match(replyText(await send('/project new 42')), /only a number/);
  assert.deepEqual(calls, []);
});

test('a contact creating a project switches to it; owner commands act as owner or for a named contact', async () => {
  const { send, calls } = fixture();
  assert.match(replyText(await send('/project new Shop front')), /Created project "Shop front" \(9\) and switched to it/);
  assert.match(replyText(await send('/project retire 2')), /Retired project/);
  assert.match(replyText(await send('/project rename 1 Site')), /Renamed project 1/);
  assert.deepEqual(calls, ['proj.create Shop front', 'proj.use 9', 'proj.retire 2 false', 'proj.rename 1 Site false']);
  calls.length = 0;
  assert.match(replyText(await send('/project new Shop front Tess', asBoss)), /for Tess/);
  assert.match(replyText(await send('/project new Shop front', asBoss)), /Created project "Shop front"/);
  assert.match(replyText(await send('/project retire 3', asBoss)), /Retired/);
  assert.match(replyText(await send('/project link 1 ChatGPT https://chatgpt.com/g/g-p-1', asBoss)), /Linked/);
  assert.match(replyText(await send('/project assign 1 tess', asBoss)), /belongs to Tess/);
  assert.match(replyText(await send('/project unassign Tess', asBoss)), /Cleared/);
  assert.deepEqual(calls, [
    `proj.create Shop front ${trusted}`, 'proj.create Shop front', 'proj.retire 3 true',
    'proj.link 1 chatgpt https://chatgpt.com/g/g-p-1', `proj.assign 1 ${trusted}`, `proj.unassign ${trusted}`,
  ]);
});

test('/disable and /policy ask for confirmation and apply only on yes as the very next message', async () => {
  const { send, calls } = fixture();
  assert.equal(replyText(await send('/disable Gus', asBoss)), 'Disable Gus? Reply yes to confirm.');
  assert.deepEqual(calls, []);
  assert.deepEqual(await send('no', asBoss), FORWARD);
  assert.deepEqual(await send('yes', asBoss), FORWARD);
  assert.deepEqual(calls, []);
  await send('/disable Gus', asBoss);
  assert.match(replyText(await send(' YES ', asBoss)), /Disabled/);
  assert.deepEqual(calls, [`admin.disable ${guest}`]);
  assert.deepEqual(await send('yes', asBoss), FORWARD);
  assert.deepEqual(calls, [`admin.disable ${guest}`]);
  calls.length = 0;
  assert.match(replyText(await send('/policy Gus trusted', asBoss)), /Reply yes to confirm/);
  assert.match(replyText(await send('yes', asBoss)), /now/);
  assert.match(replyText(await send('/policy Gus media off', asBoss)), /Reply yes to confirm/);
  await send('yes', asBoss);
  assert.deepEqual(calls, [`admin.role ${guest} trusted`, `admin.cap ${guest} media false`]);
});

test('a confirmation is not applied after another message, after expiry, or from another chat', async () => {
  const { send, services, menus, calls } = fixture();
  await send('/disable Gus', asBoss);
  assert.match(replyText(await send('/status', asBoss)), /all good/);
  assert.deepEqual(await send('yes', asBoss), FORWARD);
  await send('/disable Gus', asBoss);
  assert.deepEqual(await send('yes', { contact: boss, ownerChat: false }), FORWARD);
  assert.match(replyText(await send('yes', asBoss)), /Disabled/);
  const at = (text: string, now: number): CommandContext => ({ ...asBoss, text, now });
  await handleCommand(at('/disable Gus', T0), services, menus);
  assert.deepEqual(await handleCommand(at('yes', T0 + 2 * MINUTE + 1), services, menus), FORWARD);
  assert.deepEqual(calls, [`admin.disable ${guest}`]);
});

test('owner policy changes refuse owner-only capabilities and unknown capabilities', async () => {
  const { send, calls } = fixture();
  assert.match(replyText(await send('/policy Gus admin on', asBoss)), /never granted/);
  assert.match(replyText(await send('/policy Gus nonsense on', asBoss)), /Unknown capability/);
  assert.equal(replyText(await send('/policy Gus', asBoss)).startsWith('Usage:'), true);
  assert.deepEqual(calls, []);
});

test('quota and ttl apply through the admin port with parsed values', async () => {
  const { send, calls } = fixture();
  assert.match(replyText(await send('/quota Gus 8', asBoss)), /8 active projects/);
  assert.match(replyText(await send('/ttl Gus 12h', asBoss)), /12h/);
  assert.match(replyText(await send('/ttl Gus never', asBoss)), /never/);
  assert.match(replyText(await send('/ttl Gus soon', asBoss)), /lifetime/);
  assert.match(replyText(await send('/quota Gus lots', asBoss)), /^Usage:/);
  assert.match(replyText(await send('/enable Nobody', asBoss)), /No contact/);
  assert.deepEqual(calls, [`admin.quota ${guest} 8`, `admin.ttl ${guest} 720`, `admin.ttl ${guest} null`]);
});

test('a quoted warelay reply routes plain text to its conversation only when the contact may switch', async () => {
  const { send } = fixture();
  assert.deepEqual(await send('and then?', { quotedReplyId: 'reply-2' }), { kind: 'forward', conversation: 2 });
  assert.deepEqual(await send('and then?', { quotedReplyId: 'unknown' }), FORWARD);
  assert.deepEqual(await send('and then?', { quotedReplyId: 'reply-2', contact: guest }), FORWARD);
  assert.deepEqual(await send('/zzzzzz', { quotedReplyId: 'reply-2' }), { kind: 'forward', conversation: 2 });
});

test('replies mark commands as code and labels as bold, once, and keep prose outside the code', async () => {
  const { send } = fixture();
  const raw = (await send('/help switch', { contact: trusted }));
  assert.equal(raw.kind, 'reply');
  const text = raw.kind === 'reply' ? raw.text : '';
  assert.match(text, /^\*\*Make a chat active\*\*\n`\/switch <n\|name>`/);
  assert.match(text, /\*\*Example:\*\* `\/switch 2`/);
  const list = await send('/help', { contact: trusted });
  const listed = list.kind === 'reply' ? list.text : '';
  assert.match(listed, /^\*\*Commands\*\*\n`\/help \[command\]` - /);
  assert.match(listed, /Send `\/help <command>` for usage\.$/);
  assert.equal(formatReply(listed, COMMANDS), listed);
});

test('/model lists enabled assistants, switches by number, pick menu or name, handles same/unknown, and respects model.choose', async () => {
  const { send, services, menus, calls } = fixture();
  const listRaw = await send('/model', { contact: guest });
  assert.equal(listRaw.kind, 'reply');
  const listFormatted = listRaw.kind === 'reply' ? listRaw.text : '';
  assert.match(listFormatted, /^\*\*\[1\]\*\* ChatGPT \*\*\(current\)\*\*, paused until /);
  assert.match(listFormatted, /\*\*\[2\]\*\* Claude\n\*\*\[3\]\*\* Gemini\nSwitch with `\/model <n>`\.$/);
  assert.equal(formatReply(listFormatted, COMMANDS), listFormatted);

  // Bare number pick from /model menu works once.
  const picked = await send('2', { contact: guest });
  assert.equal(picked.kind, 'reply');
  assert.equal(picked.kind === 'reply' ? picked.text : '', 'Now using **Claude**. Your next message goes to Claude.');
  assert.deepEqual(await send('3', { contact: guest }), FORWARD);

  // Alias /m, case-insensitive name, same choice, unknown choice, -h and owner chat.
  assert.match(replyText(await send('/m GEMINI', { contact: guest })), /Now using Gemini\. Your next message goes to Gemini\./);
  assert.match(replyText(await send('/model gemini', { contact: guest })), /Already using Gemini\. Nothing changed\./);
  const unknown = replyText(await send('/model grok', { contact: guest }));
  assert.match(unknown, /\[3\] Gemini \(current\)/);
  assert.match(replyText(await send('/m -h', { contact: guest })), /Short form: \/m/);
  assert.match(replyText(await send('/model chatgpt', asBoss)), /Now using ChatGPT/);

  // Without model.choose (e.g. legacy policy.json without the capability), /model is denied.
  const restricted: CommandServices = { ...services, policy: { ...services.policy, can: (contact, cap, ownerChat) => cap !== 'model.choose' && services.policy.can(contact, cap, ownerChat) } };
  const denied = await handleCommand({ contact: guest, ownerChat: false, text: '/model', now: T0 + 10_000 }, restricted, menus);
  assert.equal(replyText(denied), 'Not available to you.');
  assert.deepEqual(calls, ['model.choose 2', 'model.choose GEMINI', 'model.choose gemini', 'model.choose grok', 'model.choose chatgpt']);
});
