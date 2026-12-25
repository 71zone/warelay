import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AssistantSettings } from './contracts.js';
import { DEFAULT_RETRIES_BEFORE_FALLBACK, LEGACY_PROVIDER, MAX_RETRIES_BEFORE_FALLBACK } from './providers.js';

export const DEFAULT_CONVERSATION_TTL_MINUTES = 1440;
export const CURRENT_VERSION = 4;
/** Recent turns kept per conversation for provider handoff, and the longest text kept per turn. */
export const MAX_TURNS = 16;
export const MAX_TURN_CHARS = 2000;
/** Warelay reply message ids kept per conversation so a quoted reply can route back to it. */
export const MAX_REPLY_IDS = 200;
/** Longest project name or conversation title. */
export const MAX_NAME_CHARS = 60;
/** Words a command reads as a verb, so they can never name a project. */
export const RESERVED_PROJECT_NAMES: readonly string[] = ['new', 'none', 'rename', 'retire', 'restore', 'retry', 'all', 'link', 'assign', 'unassign'];
/** A project owned by the warelay owner is counted under this key. Contact ids are never empty. */
export const OWNER_COUNTER_KEY = '';

const ttlSchema = z.number().int().positive().refine(minutes => Number.isSafeInteger(minutes * 60_000), 'Conversation lifetime is out of range.');
const timestampSchema = z.number().int().nonnegative();
/**
 * `working`: claimed, the assistant provably has nothing yet. `submitting`: the assistant may have the message. `interrupted`: warelay died while it was
 * `submitting`, and the contact still has to be told.
 */
const deliveryStatus = z.enum(['working', 'submitting', 'interrupted', 'done', 'failed']);
const turnSchema = z.object({ role: z.enum(['user', 'assistant']), provider: z.string().min(1), text: z.string(), at: timestampSchema });

/** One thread between a contact and the assistants. Exactly one of a contact's conversations is `active`, or none (the next message starts one). */
const conversationSchema = z.object({
  id: z.string().min(1),
  /** Stable per contact and never reused. */
  n: z.number().int().positive(),
  title: z.string().min(1).nullable(),
  state: z.enum(['active', 'archived']),
  /** When the conversation began talking: its lifetime counts from here, and from the first saved reference when it had none yet. */
  startedAt: timestampSchema,
  projectId: z.string().min(1).nullable(),
  /** The saved conversation on each provider. */
  refs: z.record(z.string().min(1), z.string().min(1)),
  /** Text of the last few turns, only so another provider can continue the conversation. */
  turns: z.array(turnSchema),
  replyIds: z.array(z.string().min(1)),
});
const routeSchema = z.object({
  contactId: z.string().min(1), name: z.string(), enabled: z.boolean(),
  provider: z.string().min(1).nullable().default(null),
  conversationTtlMinutes: ttlSchema.nullable(), error: z.string().nullable(),
  defaultProjectId: z.string().min(1).nullable(),
  /** The number the next conversation gets. */
  nextConversationNumber: z.number().int().positive(),
  conversations: z.array(conversationSchema),
});
const projectSchema = z.object({
  id: z.string().min(1),
  /** Stable per owner and never reused. */
  n: z.number().int().positive(),
  name: z.string().min(1),
  /** Owning contact id, or null for the warelay owner. */
  owner: z.string().min(1).nullable(),
  retired: z.boolean(),
  /** The linked workspace on each provider, as the provider's reference policy canonicalizes it. One link belongs to one project. */
  links: z.record(z.string().min(1), z.string().min(1)),
});
const deliverySchema = z.object({ key: z.string(), contactId: z.string().min(1), status: deliveryStatus });
const attachmentSchema = z.object({ kind: z.enum(['image', 'video', 'audio', 'document']), path: z.string().min(1), fileName: z.string(), mimeType: z.string() });
/** An accepted incoming message of an enabled contact that has not been answered yet. `text` already carries any quote prefix; `messageId` is the id the delivery journal uses for it; `conversation` is the conversation it was addressed to. */
const pendingSchema = z.object({
  contactId: z.string().min(1), messageId: z.string().min(1), text: z.string(), attachments: z.array(attachmentSchema), receivedAt: timestampSchema,
  conversation: z.string().min(1).nullable().default(null),
});
const aliasesSchema = z.array(z.object({ alias: z.string().min(1), canonical: z.string().min(1) }));
const settingsSchema = z.object({
  providers: z.array(z.string().min(1)).min(1), retriesBeforeFallback: z.number().int().min(0).max(MAX_RETRIES_BEFORE_FALLBACK),
  options: z.record(z.string().min(1), z.record(z.string().min(1), z.string())).default({}),
});
const stateSchema = z.object({
  version: z.literal(CURRENT_VERSION), running: z.boolean(),
  aliases: aliasesSchema,
  routes: z.array(routeSchema), deliveries: z.array(deliverySchema),
  settings: settingsSchema,
  /** Epoch ms until which a provider is paused (usage limit or repeated failure). */
  limits: z.record(z.string().min(1), timestampSchema),
  projects: z.array(projectSchema),
  /** The number the next project of each owner gets, keyed by owner contact id (`OWNER_COUNTER_KEY` for the warelay owner). */
  projectCounters: z.record(z.string(), z.number().int().positive()),
  /** Incoming messages of enabled contacts held until they are answered (or fail), so none is lost to a crash or restart. */
  pending: z.array(pendingSchema).default([]),
});

/** Version 3 held one conversation and one project per contact and provider, on the route itself. It is read, never written. */
const slotV3Schema = z.object({ conversationRef: z.string().min(1).nullable(), projectRef: z.string().min(1).nullable(), startedAt: timestampSchema.nullable() });
const stateV3Schema = z.object({
  version: z.literal(3), running: z.boolean(), aliases: aliasesSchema,
  routes: z.array(z.object({
    contactId: z.string().min(1), name: z.string(), enabled: z.boolean(),
    conversationTtlMinutes: ttlSchema.nullable(), error: z.string().nullable(),
    refs: z.record(z.string().min(1), slotV3Schema),
  })),
  deliveries: z.array(deliverySchema), settings: settingsSchema, limits: z.record(z.string().min(1), timestampSchema),
  turns: z.record(z.string().min(1), z.array(turnSchema)),
  pending: z.array(pendingSchema).default([]),
});

/** Version 2 held one conversation and project per contact, all on ChatGPT. It is read, never written. */
const stateV2Schema = z.object({
  version: z.literal(2), running: z.boolean(), aliases: aliasesSchema,
  routes: z.array(z.object({
    contactId: z.string().min(1), name: z.string(), enabled: z.boolean(),
    conversationRef: z.string().min(1).nullable(), projectRef: z.string().min(1).nullable(),
    conversationTtlMinutes: ttlSchema.nullable(), conversationStartedAt: timestampSchema.nullable(), error: z.string().nullable(),
  })),
  deliveries: z.array(deliverySchema),
});

/** Version 1 was the WhatsApp/ChatGPT-only shape. It is read, never written. */
const legacyStateSchema = z.object({
  version: z.literal(1), running: z.boolean().default(true),
  aliases: z.array(z.object({ lid: z.string().regex(/^\d+@lid$/), pn: z.string().regex(/^\d+@s\.whatsapp\.net$/) })).default([]),
  routes: z.array(z.object({
    jid: z.string(), name: z.string(), enabled: z.boolean(), conversationUrl: z.string().url().nullable(), error: z.string().nullable(),
    projectUrl: z.string().nullable().default(null),
    conversationTtlMinutes: ttlSchema.nullable().default(DEFAULT_CONVERSATION_TTL_MINUTES),
    conversationStartedAt: timestampSchema.nullable().default(null),
  })),
  deliveries: z.array(z.object({ key: z.string(), jid: z.string(), status: deliveryStatus })),
});

export type ConversationRecord = z.infer<typeof conversationSchema>;
/** A conversation as callers see it: everything but the turn log and the reply ids. */
export type Conversation = Omit<ConversationRecord, 'turns' | 'replyIds'>;
export type RouteRecord = z.infer<typeof routeSchema>;
export type Route = Omit<RouteRecord, 'conversations'> & { conversations: Conversation[] };
export type ProjectRecord = z.infer<typeof projectSchema>;
export type Delivery = z.infer<typeof deliverySchema>;
export type PendingMessage = z.infer<typeof pendingSchema>;
export type PersistedState = z.infer<typeof stateSchema>;

export const defaultSettings = (): AssistantSettings => ({ providers: [LEGACY_PROVIDER], retriesBeforeFallback: DEFAULT_RETRIES_BEFORE_FALLBACK, options: {} });
export const emptyState = (): PersistedState => ({
  version: CURRENT_VERSION, running: false, aliases: [], routes: [], deliveries: [], settings: defaultSettings(), limits: {}, projects: [], projectCounters: {}, pending: [],
});

export function describeIssues(error: z.ZodError): string {
  return error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

/** Collapses whitespace so one name has one spelling. */
export function tidyName(name: string): string { return name.replace(/\s+/g, ' ').trim(); }
/** Why `name` cannot name a project (already tidied), or null when it can. */
export function projectNameProblem(name: string): string | null {
  if (name.length === 0) return 'A project needs a name.';
  if (name.length > MAX_NAME_CHARS) return `A project name can have at most ${MAX_NAME_CHARS} characters.`;
  if (/^\d+$/.test(name)) return 'A project name cannot be only a number: numbers pick a project.';
  if (RESERVED_PROJECT_NAMES.includes(name.toLowerCase())) return `"${name}" is a command word and cannot name a project.`;
  return null;
}
/** The first free spelling of `base` among `taken` (lower-cased names): `base`, then `base (2)`, `base (3)`, and so on. */
export function freeName(base: string, taken: ReadonlySet<string>): string {
  const clean = tidyName(base).slice(0, MAX_NAME_CHARS - 5).trim() || 'Project';
  for (let suffix = 1; ; suffix++) {
    const candidate = suffix === 1 ? clean : `${clean} (${suffix})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** The earliest of the given times, or `fallback` when none is known. */
function earliest(times: readonly (number | null)[], fallback: number): number {
  const known = times.filter((time): time is number => time !== null);
  return known.length === 0 ? fallback : Math.min(...known);
}

/**
 * Each v3 route that held any saved conversation becomes one active conversation (number 1), and each that held any project becomes one project owned by the contact,
 * named after it and set as its default. A link another contact's project already claims stays a duplicate here, so loading rejects the document as it always did.
 */
function migrateV3(old: z.infer<typeof stateV3Schema>, baseline: number): z.input<typeof stateSchema> {
  const canonical = new Map(old.aliases.map(({ alias, canonical: target }) => [alias, target]));
  const ownerOf = (id: string): string => canonical.get(id) ?? id;
  const projects: ProjectRecord[] = [];
  const counters: Record<string, number> = {};
  const claimed = new Map<string, string>();
  const names = new Set<string>();
  const turnsLeft = new Map(Object.entries(old.turns));
  const routes: RouteRecord[] = old.routes.map(route => {
    const held = Object.entries(route.refs).flatMap(([provider, slot]) => slot.conversationRef === null ? [] : [{ provider, ref: slot.conversationRef, startedAt: slot.startedAt }]);
    const linked = Object.entries(route.refs).flatMap(([provider, slot]) => slot.projectRef === null ? [] : [{ provider, ref: slot.projectRef }]);
    let project: ProjectRecord | null = null;
    if (linked.length > 0) {
      const links: Record<string, string> = {};
      for (const { provider, ref } of linked) {
        const key = `${provider}\0${ref}`;
        const previous = claimed.get(key);
        if (previous === ownerOf(route.contactId)) continue;
        links[provider] = ref;
        if (previous === undefined) claimed.set(key, ownerOf(route.contactId));
      }
      const tidy = tidyName(route.name) || route.contactId;
      const name = freeName(projectNameProblem(tidy) === null ? tidy : `${tidy} project`, names);
      names.add(name.toLowerCase());
      const n = counters[route.contactId] ?? 1;
      counters[route.contactId] = n + 1;
      project = { id: randomUUID(), n, name, owner: route.contactId, retired: false, links };
      projects.push(project);
    }
    const turnsKey = ownerOf(route.contactId);
    const conversations: ConversationRecord[] = held.length === 0 ? [] : [{
      id: randomUUID(), n: 1, title: null, state: 'active', startedAt: earliest(held.map(item => item.startedAt), baseline), projectId: project?.id ?? null,
      refs: Object.fromEntries(held.map(item => [item.provider, item.ref])),
      turns: turnsLeft.get(turnsKey) ?? [], replyIds: [],
    }];
    if (conversations.length > 0) turnsLeft.delete(turnsKey);
    return {
      contactId: route.contactId, name: route.name, enabled: route.enabled, provider: null, conversationTtlMinutes: route.conversationTtlMinutes, error: route.error,
      defaultProjectId: project?.id ?? null, nextConversationNumber: conversations.length + 1, conversations,
    };
  });
  return {
    version: CURRENT_VERSION, running: old.running, aliases: old.aliases, routes, deliveries: old.deliveries, settings: old.settings, limits: old.limits,
    projects, projectCounters: counters, pending: old.pending,
  };
}

/** Validates a stored document and migrates it to the current version in memory. Never writes. `baseline` is the birth given to a migrated conversation whose start was not recorded. */
export function parseStored(raw: unknown, baseline: number): PersistedState {
  const version = typeof raw === 'object' && raw !== null && 'version' in raw ? raw.version : undefined;
  try {
    if (version === 1 || version === 2 || version === 3) {
      let v3: z.infer<typeof stateV3Schema>;
      if (version === 3) v3 = stateV3Schema.parse(raw);
      else {
        let old: z.infer<typeof stateV2Schema>;
        if (version === 1) {
          const legacy = legacyStateSchema.parse(raw);
          old = {
            version: 2, running: legacy.running,
            aliases: legacy.aliases.map(({ lid, pn }) => ({ alias: lid, canonical: pn })),
            routes: legacy.routes.map(route => ({
              contactId: route.jid, name: route.name, enabled: route.enabled,
              conversationRef: route.conversationUrl, projectRef: route.projectUrl,
              conversationTtlMinutes: route.conversationTtlMinutes, conversationStartedAt: route.conversationStartedAt, error: route.error,
            })),
            deliveries: legacy.deliveries.map(({ key, jid, status }) => ({ key, contactId: jid, status })),
          };
        } else old = stateV2Schema.parse(raw);
        // Everything saved before providers existed belongs to ChatGPT.
        v3 = stateV3Schema.parse({
          version: 3, running: old.running, aliases: old.aliases,
          routes: old.routes.map(({ conversationRef, projectRef, conversationStartedAt, ...route }) => ({ ...route, refs: { [LEGACY_PROVIDER]: { conversationRef, projectRef, startedAt: conversationStartedAt } } })),
          deliveries: old.deliveries, settings: defaultSettings(), limits: {}, turns: {}, pending: [],
        });
      }
      return stateSchema.parse(migrateV3(v3, baseline));
    }
    if (version !== CURRENT_VERSION) throw new Error(`Unsupported saved state version ${String(version)}. This build reads versions 1 to ${CURRENT_VERSION}.`);
    return stateSchema.parse(raw);
  } catch (error) {
    if (error instanceof z.ZodError) throw new Error(`Saved state is invalid: ${describeIssues(error)}`);
    throw error;
  }
}
