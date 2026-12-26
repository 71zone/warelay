import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJsonStatePersistence } from '../../src/adapters/storage/json-state.js';
import { chatgptReferences } from '../../src/adapters/chatgpt/references.js';
import type { Assistant, AssistantAdapter, AssistantReferencePolicy, MessagingAdapter, ReplyBlock } from '../../src/core/contracts.js';
import { createAssistantRouter } from '../../src/core/router.js';
import { RoutingState, type PersistedState, type ProviderReferences, type StatePersistence } from '../../src/core/state.js';

export const aliasPair = { alias: '123456789@lid', canonical: '14155551234@s.whatsapp.net' };
export const projectA = `https://chatgpt.com/g/g-p-${'a'.repeat(32)}`;
export const minute = 60_000;

/**
 * A second, unrelated reference scheme: opaque non-URL strings (`ws:<name>`, `ws:<name>/thread:<id>`, `thread:<id>`).
 * Used to prove that core stores whatever the injected policy canonicalizes and never parses references itself.
 */
export const opaqueReferences: AssistantReferencePolicy = (() => {
  const project = (ref: string): string => {
    const match = /^ws:([A-Za-z0-9-]{1,32})$/.exec(ref.trim());
    if (!match?.[1]) throw new Error('Workspace reference must look like ws:<name>.');
    return `ws:${match[1].toLowerCase()}`;
  };
  return {
    normalizeProject: project,
    normalizeConversation(ref, projectRef) {
      const expected = projectRef === null ? null : project(projectRef);
      const match = /^(?:(ws:[A-Za-z0-9-]{1,32})\/)?thread:([0-9a-z]+)$/.exec(ref.trim());
      if (!match?.[2]) throw new Error('Thread reference must look like [ws:<name>/]thread:<id>.');
      const scope = match[1] ? project(match[1]) : null;
      if (scope !== expected) throw new Error('Thread does not belong to the assigned workspace.');
      return `${scope ? `${scope}/` : ''}thread:${match[2]}`;
    },
  };
})();

export async function withDirectory(run: (directory: string) => Promise<void>, prefix = 'warelay-core-'): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

/** Loads RoutingState from `<directory>/state.json` through the real JSON adapter. A single policy is the policy of the `chatgpt` provider, the only one tests use unless they pass a map. */
export function loadState(directory: string, now?: () => number, references: AssistantReferencePolicy | ProviderReferences = chatgptReferences): Promise<RoutingState> {
  const map: ProviderReferences = 'normalizeProject' in references ? { chatgpt: references as AssistantReferencePolicy } : references as ProviderReferences;
  return RoutingState.load(createJsonStatePersistence(directory), map, now);
}

/** In-memory persistence that records every write; `stored` is what a later load would read. */
export function memoryPersistence(initial?: unknown): StatePersistence & { writes: PersistedState[]; stored(): unknown } {
  let stored = initial;
  const writes: PersistedState[] = [];
  return {
    writes,
    stored: () => stored,
    read: async () => stored,
    write: async state => { writes.push(state); stored = JSON.parse(JSON.stringify(state)); },
  };
}

/** Saves `ref` as the contact's saved conversation on `provider` in its active conversation, starting one first when the contact has none. */
export async function saveConversation(store: RoutingState, contactId: string, provider: string, ref: string): Promise<void> {
  const resolved = await store.resolveConversation(contactId, null);
  if (!resolved) throw new Error('Contact has no route.');
  await store.conversation(contactId, resolved.conversation.id, provider, ref);
}

/** Plain-text view of reply blocks for tests that only care about the words. */
export function replyText(blocks: ReplyBlock[]): string {
  return blocks.map(block => block.type === 'markdown' ? block.text : block.type === 'draft' ? [block.title, block.text].filter(Boolean).join('\n\n') : block.type === 'code' ? block.code : block.type === 'table' ? [block.header, ...block.rows].map(row => row.join(' | ')).join('\n') : block.type === 'widget' ? block.text : `[${block.attachment.fileName}]`).join('\n\n');
}

export const providerNames = { channelName: 'WhatsApp' };

/** Inert messaging adapter for core tests; override only what a test observes. */
export function fakeChannel(overrides: Partial<MessagingAdapter> & { sendText?: (contactId: string, text: string) => Promise<void> } = {}): MessagingAdapter {
  const { sendText, ...rest } = overrides;
  return {
    start: async () => {}, stop: async () => {},
    contacts: () => [], chats: () => [], identities: () => [],
    hasSavedSession: () => false,
    ownId: () => null,
    resolveContact: input => { throw new Error(`Unexpected contact lookup: ${input}`); },
    sendReply: async (contactId, blocks) => { await sendText?.(contactId, replyText(blocks)); return []; },
    ...rest,
  };
}

/** Inert single-provider adapter (id `chatgpt`); `reply` rejects unless a test supplies one. */
export function fakeAdapter(overrides: Partial<AssistantAdapter> = {}): AssistantAdapter {
  return {
    id: 'chatgpt',
    references: chatgptReferences,
    start: async () => {}, stop: async () => {},
    listProjects: async () => [],
    check: async () => null,
    reply: async () => { throw new Error('Unexpected prompt submission'); },
    ...overrides,
  };
}

/** The assistant the bridge and application talk to, over one fake `chatgpt` adapter and a single-provider setting: nothing limited. */
export function fakeAssistant(overrides: Partial<AssistantAdapter> = {}): Assistant {
  return createAssistantRouter({
    adapters: [fakeAdapter(overrides)], logger: () => {}, pause: async () => {},
    port: { settings: () => ({ providers: ['chatgpt'], retriesBeforeFallback: 2, options: {} }), limitedUntil: () => null, markLimited: async () => {} },
  });
}
