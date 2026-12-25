import { randomUUID } from 'node:crypto';
import type { AssistantReferencePolicy, AssistantSettings, Contact, IdentityAlias, ProviderId, ProviderRefs, Turn } from './contracts.js';
import { MAX_RETRIES_BEFORE_FALLBACK, providerName, providerOptionSpecs } from './providers.js';
import {
  DEFAULT_CONVERSATION_TTL_MINUTES, MAX_REPLY_IDS, MAX_TURN_CHARS, MAX_TURNS, OWNER_COUNTER_KEY,
  emptyState, freeName, parseStored,
  type Conversation, type ConversationRecord, type Delivery, type PendingMessage, type PersistedState, type ProjectRecord, type Route, type RouteRecord,
} from './state-schema.js';

export { DEFAULT_CONVERSATION_TTL_MINUTES, projectNameProblem, tidyName, MAX_NAME_CHARS } from './state-schema.js';
export type { Conversation, ConversationRecord, Delivery, PendingMessage, PersistedState, ProjectRecord, Route } from './state-schema.js';

/** A pending incoming message older than this is discarded: the answer would no longer be timely, and its photos are purged from the media store by then. */
export const MAX_PENDING_AGE_MS = 24 * 60 * 60_000;

/** Storage port. `read` returns the raw stored document or undefined when nothing is stored yet; `write` replaces it atomically. */
export interface StatePersistence {
  read(): Promise<unknown | undefined>;
  write(state: PersistedState): Promise<void>;
}
/** Reference validation per provider id. Every provider that may appear in saved state must be listed. */
export type ProviderReferences = Readonly<Record<ProviderId, AssistantReferencePolicy>>;

/** A refused change whose message is a plain sentence a WhatsApp user can read. Any other error is a fault and is never shown as is. */
export class StateRuleError extends Error {}

/** The contact's active conversation, if it has one. */
export function activeConversation<T extends Pick<Conversation, 'state'>>(route: { conversations: T[] }): T | undefined {
  return route.conversations.find(conversation => conversation.state === 'active');
}
/** A contact's active conversation for display: preferring the contact's chosen enabled assistant, else the first enabled one holding a saved reference. */
export function conversationLifecycle(route: Route | undefined, order: readonly ProviderId[], now: number): { ttlMinutes: number | null; conversationRef: string | null; provider: ProviderId; startedAt: number | null; expiresAt: number | null; expired: boolean } {
  const ttlMinutes = route ? route.conversationTtlMinutes : DEFAULT_CONVERSATION_TTL_MINUTES;
  const active = route && activeConversation(route);
  const preferred = route?.provider && order.includes(route.provider) ? route.provider : order[0] ?? '';
  const provider = active?.refs[preferred] !== undefined ? preferred : order.find(id => active?.refs[id] !== undefined) ?? preferred;
  const conversationRef = active?.refs[provider] ?? null;
  const startedAt = active && conversationRef ? active.startedAt : null;
  const expiresAt = startedAt !== null && ttlMinutes !== null ? startedAt + ttlMinutes * 60_000 : null;
  return { ttlMinutes, conversationRef, provider, startedAt, expiresAt, expired: expiresAt !== null && now >= expiresAt };
}

const holdsRefs = (conversation: Pick<Conversation, 'refs'>): boolean => Object.keys(conversation.refs).length > 0;
const isEmpty = (conversation: ConversationRecord): boolean => !holdsRefs(conversation) && conversation.turns.length === 0 && conversation.replyIds.length === 0;
const ownerCounterKey = (owner: string | null): string => owner ?? OWNER_COUNTER_KEY;

function aliasMap(aliases: IdentityAlias[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const { alias, canonical } of aliases) {
    if (alias === canonical) throw new Error(`Saved state aliases ${alias} to itself.`);
    if (map.has(alias) && map.get(alias) !== canonical) throw new Error(`Saved state gives ${alias} more than one canonical identity.`);
    map.set(alias, canonical);
  }
  for (const canonical of map.values()) if (map.has(canonical)) throw new Error(`Saved state chains identity aliases through ${canonical}.`);
  return map;
}

/** Messages of an enabled contact are taken in, and so are those of one an error paused: they wait until it is enabled again. A deliberate pause has no error. */
const accepting = (route: Pick<RouteRecord, 'enabled' | 'error'>): boolean => route.enabled || route.error !== null;

export class RoutingState {
  private writes: Promise<void> = Promise.resolve();
  private readonly aliases: Map<string, string>;
  private constructor(private data: PersistedState, private readonly persistence: StatePersistence, private readonly references: ProviderReferences, private readonly now: () => number) {
    this.aliases = aliasMap(data.aliases);
  }

  /**
   * Reads, validates and (for older versions) migrates saved state entirely in memory. Nothing is written
   * unless every check passes, so a rejected load leaves the stored document byte-for-byte untouched.
   * `references` lists every provider the saved state may mention.
   */
  static async load(persistence: StatePersistence, references: ProviderReferences, now: () => number = Date.now): Promise<RoutingState> {
    const raw = await persistence.read();
    const baseline = now();
    if (!Number.isSafeInteger(baseline) || baseline < 0) throw new Error('Clock returned an unusable timestamp.');
    const data: PersistedState = raw === undefined ? emptyState() : parseStored(raw, baseline);
    const known = new Set(Object.keys(references));
    const unknown = (provider: string): Error => new Error(`Saved state mentions the assistant "${provider}", which this build does not provide.`);
    for (const provider of [...data.settings.providers, ...Object.keys(data.limits)]) if (!known.has(provider)) throw unknown(provider);
    if (new Set(data.settings.providers).size !== data.settings.providers.length) throw new Error('Saved state lists an assistant more than once.');
    const canonical = aliasMap(data.aliases);
    const ownerOf = (id: string): string => canonical.get(id) ?? id;
    const byId = new Map<string, ProjectRecord>();
    const claims = new Map<string, string>();
    const numbers = new Set<string>();
    const names = new Set<string>();
    for (const project of data.projects) {
      if (byId.has(project.id)) throw new Error(`Saved state has more than one project with the id ${project.id}.`);
      byId.set(project.id, project);
      const owner = ownerCounterKey(project.owner);
      if (numbers.has(`${owner}\0${project.n}`)) throw new Error(`Saved state numbers two projects ${project.n} for the same owner.`);
      numbers.add(`${owner}\0${project.n}`);
      data.projectCounters[owner] = Math.max(data.projectCounters[owner] ?? 1, project.n + 1);
      if (!project.retired) {
        const key = `${owner}\0${project.name.toLowerCase()}`;
        if (names.has(key)) throw new Error(`Saved state gives two active projects of one owner the name "${project.name}".`);
        names.add(key);
      }
      for (const provider of Object.keys(project.links)) {
        if (!known.has(provider)) throw unknown(provider);
        const link = project.links[provider] = references[provider]!.normalizeProject(project.links[provider]!);
        const claim = `${provider}\0${link}`;
        if (claims.has(claim)) throw new Error(`Saved state links one workspace to more than one project (${link}). Fix the saved state before starting.`);
        claims.set(claim, project.id);
      }
    }
    const seen = new Set<string>();
    const saved = new Map<string, string>();
    for (const route of data.routes) {
      if (seen.has(route.contactId)) throw new Error(`Saved state has more than one route for ${route.contactId}.`);
      seen.add(route.contactId);
      if (route.provider !== null && !known.has(route.provider)) throw unknown(route.provider);
      const owner = ownerOf(route.contactId);
      if (route.defaultProjectId !== null) {
        const project = byId.get(route.defaultProjectId);
        if (!project || project.retired || project.owner === null || ownerOf(project.owner) !== owner) throw new Error(`Saved state gives ${route.name} a default project it does not own or that is retired.`);
      }
      const numbered = new Set<number>();
      let active = 0;
      for (const conversation of route.conversations) {
        if (numbered.has(conversation.n)) throw new Error(`Saved state numbers two conversations ${conversation.n} for ${route.name}.`);
        numbered.add(conversation.n);
        route.nextConversationNumber = Math.max(route.nextConversationNumber, conversation.n + 1);
        if (conversation.state === 'active') active++;
        const project = conversation.projectId === null ? undefined : byId.get(conversation.projectId);
        if (conversation.projectId !== null && !project) throw new Error(`Saved state puts a conversation of ${route.name} in an unknown project.`);
        for (const provider of Object.keys(conversation.refs)) {
          if (!known.has(provider)) throw unknown(provider);
          try { conversation.refs[provider] = references[provider]!.normalizeConversation(conversation.refs[provider]!, project?.links[provider] ?? null); }
          catch (error) { throw new Error(`Saved conversation for ${route.name} does not match its saved project: ${error instanceof Error ? error.message : String(error)}`); }
          const key = `${provider}\0${conversation.refs[provider]}`;
          const previous = saved.get(key);
          if (previous !== undefined && previous !== owner) throw new Error(`Saved state assigns one conversation to more than one contact (${conversation.refs[provider]}). Fix the saved state before starting.`);
          saved.set(key, owner);
        }
      }
      if (active > 1) throw new Error(`Saved state has more than one active conversation for ${route.name}.`);
    }
    // A delivery cut off by a crash. Before the send was announced the assistant provably has nothing, so its message (still pending) is simply delivered again.
    // From that point on it may have been received: it is never repeated, and the contact is told instead (see Bridge.replay).
    const sameOwner = (a: string, b: string): boolean => (canonical.get(a) ?? a) === (canonical.get(b) ?? b);
    const holds = (delivery: Delivery) => (entry: PendingMessage): boolean => sameOwner(entry.contactId, delivery.contactId) && delivery.key.endsWith(`:${entry.messageId}`);
    data.deliveries = data.deliveries.filter(delivery => delivery.status !== 'working' || !data.pending.some(holds(delivery)));
    for (const delivery of data.deliveries) {
      if (delivery.status !== 'working' && delivery.status !== 'submitting') continue;
      delivery.status = 'interrupted';
      const held = holds(delivery);
      data.pending = data.pending.filter(entry => !held(entry));
    }
    const oldest = baseline - MAX_PENDING_AGE_MS;
    data.pending = data.pending.filter(entry => entry.receivedAt >= oldest && data.routes.some(route => accepting(route) && sameOwner(route.contactId, entry.contactId)));
    const state = new RoutingState(data, persistence, references, now);
    await state.save();
    return state;
  }

  private view(route: RouteRecord): Route {
    return { ...route, conversations: route.conversations.map(({ turns: _turns, replyIds: _replyIds, ...conversation }) => ({ ...conversation, refs: { ...conversation.refs } })) };
  }
  routes(): Route[] { return this.data.routes.map(route => this.view(route)); }
  route(contactId: string): Route | undefined {
    const route = this.routeRecord(contactId);
    return route && this.view(route);
  }
  private routeRecord(contactId: string): RouteRecord | undefined {
    const id = this.canonicalId(contactId);
    return this.data.routes.find(item => item.contactId === id);
  }
  isRunning(): boolean { return this.data.running; }
  async setRunning(running: boolean): Promise<void> { this.data.running = running; await this.save(); }
  canonicalId(id: string): string { return this.aliases.get(id) ?? id; }

  /** Enabled providers (first = default) and retries before reporting a failure. */
  settings(): AssistantSettings { return structuredClone(this.data.settings); }
  async setSettings(settings: AssistantSettings): Promise<void> {
    const providers = settings.providers;
    if (providers.length === 0 || new Set(providers).size !== providers.length) throw new Error('Choose at least one assistant, each at most once.');
    for (const provider of providers) if (!(provider in this.references)) throw new Error(`Unknown assistant "${provider}".`);
    if (!Number.isInteger(settings.retriesBeforeFallback) || settings.retriesBeforeFallback < 0 || settings.retriesBeforeFallback > MAX_RETRIES_BEFORE_FALLBACK) {
      throw new Error(`Retries before reporting failure must be a whole number from 0 to ${MAX_RETRIES_BEFORE_FALLBACK}.`);
    }
    const options: AssistantSettings['options'] = {};
    for (const [provider, values] of Object.entries(settings.options)) {
      if (!(provider in this.references)) throw new Error(`Unknown assistant "${provider}".`);
      const specs = providerOptionSpecs(provider);
      const kept = Object.entries(values).filter(([, value]) => value.trim() !== '');
      for (const [key, value] of kept) {
        const spec = specs.find(item => item.key === key);
        if (!spec) throw new Error(`${providerName(provider)} has no option "${key}".`);
        if (!new RegExp(`^(?:${spec.pattern})$`).test(value.trim())) throw new Error(`${providerName(provider)} ${key}: ${spec.hint}`);
      }
      if (kept.length > 0) options[provider] = Object.fromEntries(kept.map(([key, value]) => [key, value.trim()]));
    }
    this.data.settings = { providers: [...providers], retriesBeforeFallback: settings.retriesBeforeFallback, options };
    this.data.limits = {};
    await this.save();
  }
  /** The contact's chosen assistant if it is still enabled, else the default (first enabled) assistant. */
  providerOf(contactId: string): ProviderId {
    const enabled = this.data.settings.providers;
    const chosen = this.routeRecord(contactId)?.provider ?? null;
    return chosen !== null && enabled.includes(chosen) ? chosen : enabled[0] ?? '';
  }
  /** Sets the contact's chosen assistant (must be an enabled provider); creates a paused route when none exists yet. */
  async setProvider(contactId: string, provider: ProviderId): Promise<void> {
    contactId = this.canonicalId(contactId);
    if (!(provider in this.references)) throw new StateRuleError(`Unknown assistant "${provider}".`);
    if (!this.data.settings.providers.includes(provider)) throw new StateRuleError(`${providerName(provider)} is not enabled.`);
    const route = this.routeRecord(contactId);
    if (route) {
      if (route.provider === provider) return;
      route.provider = provider;
    } else {
      this.data.routes.push({ ...this.pausedRoute({ id: contactId, name: contactId.split('@')[0] || contactId }), provider });
    }
    await this.save();
  }
  /** When `provider` is usable again, or null when it is not limited now. */
  limitedUntil(provider: ProviderId): number | null {
    const until = this.data.limits[provider];
    return until !== undefined && until > this.now() ? until : null;
  }
  async markLimited(provider: ProviderId, until: number): Promise<void> {
    if (!(provider in this.references)) throw new Error(`Unknown assistant "${provider}".`);
    this.data.limits[provider] = Math.round(until);
    for (const [other, time] of Object.entries(this.data.limits)) if (time <= this.now()) delete this.data.limits[other];
    await this.save();
  }

  /**
   * Delivery keys are `<contactId>:<messageId>` by convention, but ids are opaque and may contain ':'. The owning contact is therefore
   * always passed explicitly: a key that starts with that exact id gets the canonical id as its prefix; any other key is left as is.
   */
  private ownerKey(key: string, contactId: string): string {
    const prefix = `${contactId}:`;
    return key.startsWith(prefix) ? `${this.canonicalId(contactId)}:${key.slice(prefix.length)}` : key;
  }
  /** Journal identity is (canonical contact, owner-normalized key), so equal raw keys of different contacts never collide. */
  private findDelivery(key: string, contactId: string): Delivery | undefined {
    const identity = JSON.stringify([this.canonicalId(contactId), this.ownerKey(key, contactId)]);
    return this.data.deliveries.find(row => JSON.stringify([this.canonicalId(row.contactId), this.ownerKey(row.key, row.contactId)]) === identity);
  }
  private hasWorkingDelivery(contactId: string): boolean {
    return this.data.deliveries.some(delivery => (delivery.status === 'working' || delivery.status === 'submitting') && this.canonicalId(delivery.contactId) === contactId);
  }
  private pausedRoute(contact: Contact): RouteRecord {
    return {
      contactId: contact.id, name: contact.name, enabled: false, provider: null, error: null, conversationTtlMinutes: DEFAULT_CONVERSATION_TTL_MINUTES,
      defaultProjectId: null, nextConversationNumber: 1, conversations: [],
    };
  }
  private policy(provider: ProviderId): AssistantReferencePolicy {
    const policy = this.references[provider];
    if (!policy) throw new Error(`Unknown assistant "${provider}".`);
    return policy;
  }

  // Conversations

  /** The references the assistants get for a conversation: its saved conversation per provider and its project's workspace per provider. Without a conversation: the contact's active one, else the default project alone. */
  providerRefs(contactId: string, conversationId?: string): Record<ProviderId, ProviderRefs> {
    const route = this.routeRecord(contactId);
    const conversation = route && (conversationId === undefined ? activeConversation(route) : route.conversations.find(item => item.id === conversationId));
    const project = this.projectRecord(conversation ? conversation.projectId : route?.defaultProjectId ?? null);
    return Object.fromEntries(Object.keys(this.references).map(provider => [provider, { conversationRef: conversation?.refs[provider] ?? null, projectRef: project?.links[provider] ?? null }]));
  }
  /** The workspace the contact's default project links on `provider`. */
  projectRef(route: Pick<Route, 'defaultProjectId'>, provider: ProviderId): string | null {
    return this.projectRecord(route.defaultProjectId)?.links[provider] ?? null;
  }
  /** The conversation id to record against a message: conversation number `n` when it exists, else the contact's active conversation, else null (the delivery starts one). */
  conversationTarget(contactId: string, n?: number): string | null {
    const route = this.routeRecord(contactId);
    if (!route) return null;
    return (n === undefined ? undefined : route.conversations.find(item => item.n === n))?.id ?? activeConversation(route)?.id ?? null;
  }
  /** The conversation of this contact that produced the warelay reply with this message id. */
  conversationOfReply(contactId: string, replyId: string): Conversation | undefined {
    const conversation = this.routeRecord(contactId)?.conversations.find(item => item.replyIds.includes(replyId));
    return conversation && this.light(conversation);
  }
  /** The recent turns of one conversation, oldest first. */
  turns(contactId: string, conversationId: string): Turn[] {
    return (this.routeRecord(contactId)?.conversations.find(item => item.id === conversationId)?.turns ?? []).map(turn => ({ ...turn }));
  }
  private conversationRecord(contactId: string, conversationId: string): { route: RouteRecord; conversation: ConversationRecord } {
    const route = this.routeRecord(contactId);
    const conversation = route?.conversations.find(item => item.id === conversationId);
    if (!route || !conversation) throw new Error('Conversation not found.');
    return { route, conversation };
  }
  /** Appends one turn (text only, bounded). The log only feeds provider handoff. */
  async recordTurn(contactId: string, conversationId: string, turn: Omit<Turn, 'at'>): Promise<void> {
    const { conversation } = this.conversationRecord(contactId, conversationId);
    const text = turn.text.length > MAX_TURN_CHARS ? `${turn.text.slice(0, MAX_TURN_CHARS)}…` : turn.text;
    conversation.turns = [...conversation.turns, { ...turn, text, at: this.now() }].slice(-MAX_TURNS);
    await this.save();
  }
  /** Remembers the ids of the messages warelay sent for a conversation, so a quoted reply routes back to it. */
  async recordReplyIds(contactId: string, conversationId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const { conversation } = this.conversationRecord(contactId, conversationId);
    conversation.replyIds = [...conversation.replyIds, ...ids].slice(-MAX_REPLY_IDS);
    await this.save();
  }
  /** Saves the conversation a provider holds for this conversation. The lifetime counts from the first saved reference. */
  async conversation(contactId: string, conversationId: string, provider: ProviderId, ref: string): Promise<void> {
    const { conversation } = this.conversationRecord(contactId, conversationId);
    const project = this.projectRecord(conversation.projectId);
    const normalized = this.policy(provider).normalizeConversation(ref, project?.links[provider] ?? null);
    for (const route of this.data.routes) {
      for (const other of route.conversations) {
        if (other === conversation || other.refs[provider] !== normalized) continue;
        throw new Error(this.canonicalId(route.contactId) === this.canonicalId(contactId) ? 'Conversation already belongs to another conversation.' : 'Conversation already belongs to another contact.');
      }
    }
    if (conversation.refs[provider] === normalized) return;
    if (!holdsRefs(conversation)) conversation.startedAt = this.now();
    conversation.refs[provider] = normalized;
    await this.save();
  }
  /**
   * The conversation a message belongs to. Archives the active conversation once its fixed lifetime ran out, then picks `recorded` (a conversation the message was
   * addressed to, which stays usable even if archived, unless this very call expired it), else the active one, else starts a new one in the default project.
   */
  async resolveConversation(contactId: string, recorded: string | null): Promise<{ route: Route; conversation: Conversation } | undefined> {
    const route = this.routeRecord(contactId);
    if (!route) return undefined;
    const ttl = route.conversationTtlMinutes;
    const active = activeConversation(route);
    let changed = false;
    let expired: ConversationRecord | undefined;
    if (active && ttl !== null && holdsRefs(active) && this.now() >= active.startedAt + ttl * 60_000) { active.state = 'archived'; expired = active; changed = true; }
    let target = (recorded === null ? undefined : route.conversations.find(item => item.id === recorded && item !== expired)) ?? activeConversation(route);
    if (!target) { target = this.begin(route, null, route.defaultProjectId); changed = true; }
    if (changed) await this.save();
    return { route: this.view(route), conversation: this.light(target) };
  }
  /** Starts a new active conversation in the contact's default project; the previous active one is archived but stays listed. */
  async startConversation(contactId: string, title: string | null): Promise<Conversation> {
    const route = this.requireRoute(contactId);
    const conversation = this.begin(route, title, route.defaultProjectId);
    await this.save();
    return this.light(conversation);
  }
  /** Makes conversation `n` the active one (the previously active one is archived). Reopening restarts its lifetime. */
  async activateConversation(contactId: string, n: number): Promise<Conversation> {
    const route = this.requireRoute(contactId);
    const conversation = route.conversations.find(item => item.n === n);
    if (!conversation) throw new StateRuleError(`There is no conversation ${n}.`);
    if (conversation.state !== 'active') {
      const active = activeConversation(route);
      if (active) active.state = 'archived';
      conversation.state = 'active';
      conversation.startedAt = this.now();
      await this.save();
    }
    return this.light(conversation);
  }
  /** Archives conversation `n`, or the active one. Returns null when it was already archived. */
  async archiveConversation(contactId: string, n: number | undefined): Promise<Conversation | null> {
    const route = this.requireRoute(contactId);
    const conversation = n === undefined ? activeConversation(route) : route.conversations.find(item => item.n === n);
    if (!conversation) throw new StateRuleError(n === undefined ? 'There is no active conversation.' : `There is no conversation ${n}.`);
    if (conversation.state === 'archived') return null;
    conversation.state = 'archived';
    await this.save();
    return this.light(conversation);
  }
  async renameConversation(contactId: string, title: string): Promise<Conversation> {
    const route = this.requireRoute(contactId);
    const conversation = activeConversation(route);
    if (!conversation) throw new StateRuleError('There is no active conversation.');
    conversation.title = title;
    await this.save();
    return this.light(conversation);
  }
  private requireRoute(contactId: string): RouteRecord {
    const route = this.routeRecord(contactId);
    if (!route) throw new StateRuleError('This chat has no conversations yet.');
    return route;
  }
  private light({ turns: _turns, replyIds: _replyIds, ...conversation }: ConversationRecord): Conversation { return { ...conversation, refs: { ...conversation.refs } }; }
  /** Makes a new active conversation. With `reuseEmpty`, an active conversation that holds nothing yet and has no delivery under way is retargeted instead of left behind. */
  private begin(route: RouteRecord, title: string | null, projectId: string | null, reuseEmpty = false): ConversationRecord {
    const active = activeConversation(route);
    if (active && reuseEmpty && isEmpty(active) && !this.hasWorkingDelivery(route.contactId)) {
      active.projectId = projectId;
      if (title !== null) active.title = title;
      return active;
    }
    if (active) active.state = 'archived';
    const conversation: ConversationRecord = { id: randomUUID(), n: route.nextConversationNumber++, title, state: 'active', startedAt: this.now(), projectId, refs: {}, turns: [], replyIds: [] };
    route.conversations.push(conversation);
    return conversation;
  }

  // Projects

  projects(): ProjectRecord[] { return structuredClone(this.data.projects); }
  private projectRecord(id: string | null): ProjectRecord | undefined {
    return id === null ? undefined : this.data.projects.find(project => project.id === id);
  }
  private requireProject(id: string): ProjectRecord {
    const project = this.projectRecord(id);
    if (!project) throw new StateRuleError('There is no such project.');
    return project;
  }
  private activeNames(owner: string | null, except?: string): Set<string> {
    return new Set(this.data.projects.filter(project => !project.retired && project.owner === owner && project.id !== except).map(project => project.name.toLowerCase()));
  }
  private takeProjectNumber(owner: string | null): number {
    const key = ownerCounterKey(owner);
    const n = this.data.projectCounters[key] ?? 1;
    this.data.projectCounters[key] = n + 1;
    return n;
  }
  private clearDefault(projectId: string): void {
    for (const route of this.data.routes) if (route.defaultProjectId === projectId) route.defaultProjectId = null;
  }
  private uniqueName(project: ProjectRecord, owner: string | null): string {
    return project.retired || !this.activeNames(owner, project.id).has(project.name.toLowerCase()) ? project.name : freeName(project.name, this.activeNames(owner, project.id));
  }
  private dropMismatchedRefs(project: ProjectRecord, provider: ProviderId): void {
    for (const route of this.data.routes) {
      for (const conversation of route.conversations) {
        const ref = conversation.projectId === project.id ? conversation.refs[provider] : undefined;
        if (ref === undefined) continue;
        try { this.policy(provider).normalizeConversation(ref, project.links[provider] ?? null); }
        catch { delete conversation.refs[provider]; }
      }
    }
  }

  async createProject(owner: string | null, name: string): Promise<ProjectRecord> {
    owner = owner === null ? null : this.canonicalId(owner);
    if (this.activeNames(owner).has(name.toLowerCase())) throw new StateRuleError(`There is already a project named "${name}".`);
    const project: ProjectRecord = { id: randomUUID(), n: this.takeProjectNumber(owner), name, owner, retired: false, links: {} };
    this.data.projects.push(project);
    await this.save();
    return structuredClone(project);
  }
  async renameProject(id: string, name: string): Promise<ProjectRecord> {
    const project = this.requireProject(id);
    if (!project.retired && this.activeNames(project.owner, id).has(name.toLowerCase())) throw new StateRuleError(`There is already a project named "${name}".`);
    project.name = name;
    await this.save();
    return structuredClone(project);
  }
  /** Hides the project and clears it as anyone's default. Conversations already in it keep running; nothing on an assistant is touched. */
  async retireProject(id: string): Promise<ProjectRecord> {
    const project = this.requireProject(id);
    if (!project.retired) { project.retired = true; this.clearDefault(id); await this.save(); }
    return structuredClone(project);
  }
  async restoreProject(id: string): Promise<ProjectRecord> {
    const project = this.requireProject(id);
    if (project.retired) {
      if (this.activeNames(project.owner).has(project.name.toLowerCase())) throw new StateRuleError(`There is already a project named "${project.name}". Rename one of them first.`);
      project.retired = false;
      await this.save();
    }
    return structuredClone(project);
  }
  /** Links the project to a workspace on `provider`. A workspace belongs to one project at most; the reference is validated and canonicalized by the provider's policy. */
  async linkProject(id: string, provider: ProviderId, ref: string): Promise<ProjectRecord> {
    const project = this.requireProject(id);
    const policy = this.references[provider];
    if (!policy) throw new StateRuleError(`Unknown assistant "${provider}".`);
    let link: string;
    try { link = policy.normalizeProject(ref); }
    catch (error) { throw new StateRuleError(error instanceof Error ? error.message : String(error)); }
    if (this.data.projects.some(other => other.id !== id && other.links[provider] === link)) throw new StateRuleError('That workspace already belongs to another project.');
    if (project.links[provider] !== link) {
      project.links[provider] = link;
      this.dropMismatchedRefs(project, provider);
      await this.save();
    }
    return structuredClone(project);
  }
  /** Gives the project to `owner` (null: the warelay owner) under that owner's next number, and makes it the contact's default. */
  async assignProject(id: string, owner: string | null): Promise<ProjectRecord> {
    const project = this.requireProject(id);
    owner = owner === null ? null : this.canonicalId(owner);
    const route = owner === null ? undefined : this.routeRecord(owner);
    if (owner !== null && !route) throw new StateRuleError('That contact is not set up yet.');
    if (owner !== null && project.retired) throw new StateRuleError('Restore the project before assigning it.');
    if (project.owner !== owner) {
      if (!project.retired && this.activeNames(owner).has(project.name.toLowerCase())) throw new StateRuleError(`That contact already has a project named "${project.name}". Rename one of them first.`);
      this.clearDefault(id);
      project.owner = owner;
      project.n = this.takeProjectNumber(owner);
    }
    if (route) route.defaultProjectId = id;
    await this.save();
    return structuredClone(project);
  }
  /** Clears the contact's default project; its own projects and conversations are untouched. */
  async clearDefaultProject(contactId: string): Promise<void> {
    const route = this.routeRecord(contactId);
    if (!route || route.defaultProjectId === null) return;
    route.defaultProjectId = null;
    await this.save();
  }
  /** Makes one of the contact's own active projects (or none) the default and opens a new conversation in it. */
  async useProject(contactId: string, projectId: string | null): Promise<Conversation> {
    const route = this.requireRoute(contactId);
    if (projectId !== null) {
      const project = this.projectRecord(projectId);
      if (!project || project.retired || project.owner !== route.contactId) throw new StateRuleError('There is no such project.');
    }
    route.defaultProjectId = projectId;
    const conversation = this.begin(route, null, projectId, true);
    await this.save();
    return this.light(conversation);
  }

  async linkIdentity({ alias, canonical }: IdentityAlias): Promise<void> {
    if (!alias || !canonical || alias === canonical) throw new Error('An identity alias needs two different identities.');
    if (this.aliases.has(canonical)) throw new Error(`${canonical} is itself an alias and cannot be a canonical identity.`);
    for (const target of this.aliases.values()) if (target === alias) throw new Error(`${alias} is already a canonical identity and cannot become an alias.`);
    const source = this.data.routes.find(route => route.contactId === alias);
    const target = this.data.routes.find(route => route.contactId === canonical);
    const existing = this.data.aliases.find(mapping => mapping.alias === alias);
    let changed = existing?.canonical !== canonical || source !== undefined;
    if (existing) existing.canonical = canonical;
    else this.data.aliases.push({ alias, canonical });
    this.aliases.set(alias, canonical);
    if (source && target) {
      const owner = !target.conversations.some(holdsRefs) && source.conversations.some(holdsRefs) ? source : target;
      const peer = owner === source ? target : source;
      const ttl = owner.conversationTtlMinutes === DEFAULT_CONVERSATION_TTL_MINUTES ? peer.conversationTtlMinutes : owner.conversationTtlMinutes;
      const kept = activeConversation(owner);
      for (const conversation of [...target.conversations, ...source.conversations]) if (conversation.state === 'active' && conversation !== kept) conversation.state = 'archived';
      for (const conversation of [...source.conversations].sort((a, b) => a.n - b.n)) target.conversations.push({ ...conversation, n: target.nextConversationNumber++ });
      target.defaultProjectId = owner.defaultProjectId ?? peer.defaultProjectId;
      target.provider = owner.provider ?? peer.provider;
      target.conversationTtlMinutes = ttl;
      target.error ??= source.error;
      target.enabled = (target.enabled || source.enabled) && !target.error;
      this.data.routes = this.data.routes.filter(route => route !== source);
    } else if (source) source.contactId = canonical;
    const moved = this.data.projects.filter(project => project.owner === alias);
    for (const project of moved) {
      project.owner = canonical;
      project.n = this.takeProjectNumber(canonical);
      project.name = this.uniqueName(project, canonical);
      changed = true;
    }
    delete this.data.projectCounters[alias];
    const deliveries = new Map<string, Delivery>();
    const priority = { submitting: 4, working: 3, interrupted: 2, done: 1, failed: 0 };
    for (const delivery of this.data.deliveries) {
      const contactId = this.canonicalId(delivery.contactId);
      const key = this.ownerKey(delivery.key, delivery.contactId);
      const identity = JSON.stringify([contactId, key]);
      if (contactId !== delivery.contactId || key !== delivery.key || deliveries.has(identity)) changed = true;
      const previous = deliveries.get(identity);
      if (!previous || priority[delivery.status] > priority[previous.status]) deliveries.set(identity, { ...delivery, contactId, key });
    }
    this.data.deliveries = [...deliveries.values()];
    for (const entry of this.data.pending) if (entry.contactId === alias) { entry.contactId = canonical; changed = true; }
    if (changed) await this.save();
  }
  async enable(contact: Contact): Promise<void> {
    contact = { ...contact, id: this.canonicalId(contact.id) };
    const existing = this.data.routes.find(route => route.contactId === contact.id);
    if (existing) { existing.enabled = true; existing.error = null; existing.name = contact.name; }
    else this.data.routes.push({ ...this.pausedRoute(contact), enabled: true });
    await this.save();
  }
  /** True when messages of this contact are taken in (see `accepting`). */
  accepts(contactId: string): boolean {
    const route = this.routeRecord(contactId);
    return route !== undefined && accepting(route);
  }
  /** Pauses a contact. A deliberate pause drops its waiting messages; one caused by `error` keeps them for when it is enabled again. */
  async pause(contactId: string, error: string | null = null): Promise<void> {
    contactId = this.canonicalId(contactId);
    const route = this.data.routes.find(item => item.contactId === contactId);
    if (!route) throw new Error('Contact has no route.');
    route.enabled = false; route.error = error;
    if (error === null) this.data.pending = this.data.pending.filter(entry => entry.contactId !== contactId);
    await this.save();
  }
  /**
   * Points the contact's default project at `ref` on one provider, or clears that link with null. Creates the contact's project (named after it) and a paused route when it has none yet. A
   * conversation already running on that provider is not carried over: its saved chat there is dropped, so the next message opens a new one in the project.
   */
  async setProject(contact: Contact, provider: ProviderId, ref: string | null): Promise<void> {
    const contactId = this.canonicalId(contact.id);
    const link = ref === null ? null : this.policy(provider).normalizeProject(ref);
    if (this.hasWorkingDelivery(contactId)) throw new Error('A message is being delivered for this contact. Change the project after it finishes.');
    const holder = link === null ? undefined : this.data.projects.find(project => project.links[provider] === link);
    if (holder && holder.owner !== contactId) throw new Error('Project already belongs to another contact.');
    if (holder?.retired) throw new Error('That project is retired. Restore it first.');
    const existing = this.data.routes.find(item => item.contactId === contactId);
    const route = existing ?? this.pausedRoute({ id: contactId, name: contact.name });
    const current = this.projectRecord(route.defaultProjectId);
    let project: ProjectRecord;
    if (link === null) {
      if (current?.links[provider] === undefined) return;
      delete current.links[provider];
      project = current;
    } else {
      if (current?.links[provider] === link) return;
      project = holder ?? current ?? { id: randomUUID(), n: this.takeProjectNumber(contactId), name: freeName(contact.name || contactId, this.activeNames(contactId)), owner: contactId, retired: false, links: {} };
      if (!this.data.projects.includes(project)) this.data.projects.push(project);
      project.links[provider] = link;
    }
    if (!existing) this.data.routes.push(route);
    route.defaultProjectId = project.id;
    this.retarget(route, project, provider);
    await this.save();
  }
  /** After a project's link on `provider` changed: the active conversation keeps its other chats when it can stay in the project, else it is archived (or retargeted when empty). */
  private retarget(route: RouteRecord, project: ProjectRecord, provider: ProviderId): void {
    const active = activeConversation(route);
    if (!active) return;
    const others = Object.keys(active.refs).some(id => id !== provider);
    if (active.projectId === project.id || (active.projectId === null && !others)) {
      delete active.refs[provider];
      active.projectId = project.id;
    } else if (isEmpty(active)) active.projectId = project.id;
    else active.state = 'archived';
  }
  /** Sets the fixed conversation lifetime in minutes, or null to never expire. The lifetime still counts from the existing conversation's birth. */
  async setConversationTtl(contact: Contact, minutes: number | null): Promise<void> {
    const contactId = this.canonicalId(contact.id);
    if (minutes !== null && !(Number.isSafeInteger(minutes) && minutes > 0 && Number.isSafeInteger(minutes * 60_000))) throw new Error('Conversation lifetime must be a positive whole number of minutes.');
    if (this.hasWorkingDelivery(contactId)) throw new Error('A message is being delivered for this contact. Change the lifetime after it finishes.');
    const route = this.data.routes.find(item => item.contactId === contactId);
    if (!route) this.data.routes.push({ ...this.pausedRoute({ id: contactId, name: contact.name }), conversationTtlMinutes: minutes });
    else if (route.conversationTtlMinutes === minutes) return;
    else route.conversationTtlMinutes = minutes;
    await this.save();
  }
  /** True when the delivery journal holds this message of this contact, in any status. */
  hasDelivery(contactId: string, messageId: string): boolean {
    return this.findDelivery(`${contactId}:${messageId}`, contactId) !== undefined;
  }
  async claim(key: string, contactId: string): Promise<boolean> {
    if (this.findDelivery(key, contactId)) return false;
    this.data.deliveries.push({ key: this.ownerKey(key, contactId), contactId: this.canonicalId(contactId), status: 'working' });
    await this.save();
    return true;
  }
  /** Records, before the assistant's Send is pressed, that it may receive the message from now on: after a crash it is not sent again. */
  async markSubmitting(key: string, contactId: string): Promise<void> {
    const delivery = this.findDelivery(key, contactId);
    if (!delivery) throw new Error('Unknown delivery.');
    if (delivery.status === 'submitting') return;
    delivery.status = 'submitting';
    await this.save();
  }
  /** Undoes a claim of a message that was not handed to the assistant; it stays pending. */
  async release(key: string, contactId: string): Promise<void> {
    const delivery = this.findDelivery(key, contactId);
    this.data.deliveries = this.data.deliveries.filter(row => row !== delivery);
    await this.save();
  }
  /** Deliveries a crash cut off after the assistant may have received them, whose contact has not been told yet. */
  interruptedDeliveries(): { key: string; contactId: string }[] {
    return this.data.deliveries.filter(delivery => delivery.status === 'interrupted').map(({ key, contactId }) => ({ key, contactId: this.canonicalId(contactId) }));
  }
  async finish(key: string, contactId: string, status: 'done' | 'failed'): Promise<void> {
    const delivery = this.findDelivery(key, contactId);
    if (!delivery) throw new Error('Unknown delivery.');
    delivery.status = status;
    this.dropPending(contactId, key);
    await this.save();
  }
  private dropPending(contactId: string, key: string): void {
    const identity = this.ownerKey(key, contactId);
    this.data.pending = this.data.pending.filter(entry => this.ownerKey(`${entry.contactId}:${entry.messageId}`, entry.contactId) !== identity);
  }
  /**
   * Pending messages that can be answered now, oldest first: younger than 24 hours and owned by an enabled contact. Those of a contact an error paused are kept
   * but not listed. Entries whose delivery the journal records as finished are removed; one still in progress stays, and the caller skips it.
   */
  async pendingMessages(): Promise<PendingMessage[]> {
    const oldest = this.now() - MAX_PENDING_AGE_MS;
    const keep = (entry: PendingMessage): boolean => {
      const status = this.findDelivery(`${entry.contactId}:${entry.messageId}`, entry.contactId)?.status;
      return entry.receivedAt >= oldest && this.accepts(entry.contactId) && status !== 'done' && status !== 'failed' && status !== 'interrupted';
    };
    const kept = this.data.pending.filter(keep);
    if (kept.length !== this.data.pending.length) { this.data.pending = kept; await this.save(); }
    return kept.filter(entry => this.routeRecord(entry.contactId)?.enabled).map(entry => ({ ...entry, attachments: entry.attachments.map(attachment => ({ ...attachment })) })).sort((a, b) => a.receivedAt - b.receivedAt);
  }
  /** How many messages of this contact wait to be delivered. */
  pendingCount(contactId: string): number {
    const id = this.canonicalId(contactId);
    return this.data.pending.filter(entry => entry.contactId === id).length;
  }
  /**
   * Stores an accepted message before anything else happens to it. The entry is added synchronously; the returned promise resolves once it is on disk. A message
   * the journal or the queue already holds is not stored again, but a queued one takes the new `conversation`: the id of the conversation it is addressed to.
   */
  addPending(entry: Omit<PendingMessage, 'receivedAt' | 'conversation'> & { conversation?: string | null }): Promise<void> {
    const contactId = this.canonicalId(entry.contactId);
    if (this.hasDelivery(contactId, entry.messageId)) return Promise.resolve();
    const held = this.data.pending.find(item => item.contactId === contactId && item.messageId === entry.messageId);
    if (held) {
      if (!entry.conversation || held.conversation === entry.conversation) return Promise.resolve();
      held.conversation = entry.conversation;
      return this.save();
    }
    this.data.pending.push({ ...entry, contactId, conversation: entry.conversation ?? null, receivedAt: this.now(), attachments: entry.attachments.map(attachment => ({ ...attachment })) });
    return this.save();
  }
  /** Removes one pending message without a delivery (its files vanished, or the journal already covers it). */
  async removePending(contactId: string, messageId: string): Promise<void> {
    contactId = this.canonicalId(contactId);
    const before = this.data.pending.length;
    this.data.pending = this.data.pending.filter(entry => !(entry.contactId === contactId && entry.messageId === messageId));
    if (this.data.pending.length !== before) await this.save();
  }
  /** Replaces several pending messages of one contact by the single combined prompt that will be delivered for them. */
  async combinePending(contactId: string, messageIds: readonly string[], combined: PendingMessage): Promise<void> {
    contactId = this.canonicalId(contactId);
    this.data.pending = this.data.pending.filter(entry => !(entry.contactId === contactId && messageIds.includes(entry.messageId)));
    this.data.pending.push({ ...combined, contactId });
    await this.save();
  }
  /** Snapshots synchronously, then writes in call order so a slow earlier write can never overwrite a newer one. */
  private save(): Promise<void> {
    const snapshot = structuredClone(this.data);
    const next = this.writes.then(() => this.persistence.write(snapshot));
    this.writes = next.catch(() => undefined);
    return next;
  }
}
