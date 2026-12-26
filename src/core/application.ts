import { EventEmitter } from 'node:events';
import { createAdmin, type AdminPolicyPort } from './admin.js';
import { Bridge, type ProviderNames } from './bridge.js';
import type { BridgeEvent } from './events.js';
import { handleCommand, MenuStore, quotedConversation } from './commands/index.js';
import type { Assistant, AssistantSettings, Contact, IdentityAlias, IncomingMessage, MessagingAdapter, Project, ProviderId, RecentChat } from './contracts.js';
import { ConversationService } from './conversations.js';
import { DENY_ALL_POLICY } from './policy.js';
import type { AdminPort, CommandContext, ContactId, ModelPort, PolicyPort, WorkspaceProvisioner } from './ports.js';
import { createModels } from './models.js';
import { ProjectService } from './projects.js';
import { providerName, providerOfRef } from './providers.js';
import { SingleFlight } from './single-flight.js';
import type { RoutingState, Route } from './state.js';

export interface ApplicationMetadata extends ProviderNames {
  /** Location of the user's configuration file, shown by frontends. */
  configPath: string;
}

/** What the command and project services need from outside core. Left out, contacts may not create projects and no assistant creates workspaces. */
export interface ApplicationServices {
  policy?: AdminPolicyPort;
  provisioner?: WorkspaceProvisioner;
  /** The warelay owner's own chat: the contact id whose projects belong to the owner. */
  ownerContact?: ContactId;
  admin?: AdminPort;
  /** Optional cleanup called when Application.close() runs (for example stopping the policy file watcher). */
  stop?: () => void;
}
const NO_WORKSPACES: WorkspaceProvisioner = { supports: () => false, create: async () => ({ ok: false, reason: 'No assistant can create projects.' }) };
/** The assistants' pages are checked shortly after launch, once delivery has settled, and then daily. */
const FIRST_PAGE_CHECK_MS = 5 * 60_000;
const PAGE_CHECK_EVERY_MS = 24 * 60 * 60_000;

/** One enabled assistant, with the time it is usable again when a usage limit (or repeated failure) paused it. */
export interface ProviderView { id: ProviderId; name: string; limitedUntil: number | null }
export interface AssistantView extends AssistantSettings { providerViews: ProviderView[] }

export interface ApplicationSnapshot {
  routes: Route[];
  contacts: Contact[];
  directory: Contact[];
  chats: RecentChat[];
  armed: boolean;
  channelStatus: string;
  assistantStatus: string;
  assistant: AssistantView;
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export class Application extends EventEmitter<{ change: []; log: [message: string]; qr: [text: string]; event: [event: BridgeEvent] }> {
  private readonly bridge: Bridge;
  /** The contact's conversations, projects and admin operations: one service layer for the terminal, the HTTP API and the WhatsApp commands. */
  readonly conversations: ConversationService;
  readonly projects: ProjectService;
  readonly admin: AdminPort;
  readonly models: ModelPort;
  private readonly policy: PolicyPort;
  private readonly menus = new MenuStore();
  private readonly contactTasks = new Map<string, Promise<void>>();
  private readonly services: ApplicationServices;
  private channelAttempt: Promise<void> | null = null;
  private assistantAttempt: Promise<void> | null = null;
  private resumeAttempt: Promise<void> | null = null;
  private readonly catalogs = new Map<ProviderId, SingleFlight<Project[]>>();
  private closing: Promise<void> | null = null;
  private closed = false;
  private generation = 0;
  private healTimer: NodeJS.Timeout | undefined;
  private checkTimer: NodeJS.Timeout | undefined;
  private readonly checkAbort = new AbortController();
  /** What the last page check found wrong, by provider. */
  private readonly pageProblems = new Map<ProviderId, string>();
  private channelStatus = 'disconnected';
  private assistantStatus = 'disconnected';

  constructor(readonly metadata: ApplicationMetadata, private readonly store: RoutingState, private readonly channel: MessagingAdapter, private readonly assistant: Assistant, services: ApplicationServices = {}) {
    super();
    this.services = services;
    this.policy = services.policy ?? DENY_ALL_POLICY;
    this.conversations = new ConversationService(store);
    this.projects = new ProjectService(store, services.provisioner ?? NO_WORKSPACES, this.policy, { ownerContact: () => this.ownerId() });
    this.admin = services.admin ?? createAdmin({ application: this, store, policy: services.policy ?? DENY_ALL_POLICY });
    this.models = createModels({ store, onChange: () => this.emit('change') });
    this.bridge = new Bridge(store, assistant, channel, text => this.log(text), metadata, Date.now, event => this.emit('event', event), text => this.notifyOwner(text));
  }
  /** Sends `text` to the owner's own chat; nothing happens while the owner's account is not known yet. */
  private async notifyOwner(text: string): Promise<void> {
    const owner = this.ownerId();
    if (owner !== undefined) await this.channel.sendReply(owner, [{ type: 'markdown', text }]);
  }
  private ownerId(): ContactId | undefined {
    return this.services.ownerContact ?? this.channel.ownId?.() ?? undefined;
  }
  log(text: string): void { this.emit('log', text); this.emit('change'); }
  /** Display name of the enabled assistants, default first. */
  assistantName(): string { return this.store.settings().providers.map(providerName).join(' / '); }
  /** The workspace the contact's default project links on `provider` (the default assistant by default). */
  projectRef(route: Route | undefined, provider: ProviderId = this.primaryProvider()): string | null { return route ? this.store.projectRef(route, provider) : null; }
  /** The contact that owns the project linked to each workspace on `provider` (the default assistant by default), by workspace ref, leaving out the contact `except`. */
  projectOwners(provider: ProviderId = this.primaryProvider(), except?: string): Map<string, { id: string; name: string }> {
    const names = new Map(this.store.routes().map(route => [route.contactId, route.name]));
    const owners = new Map<string, { id: string; name: string }>();
    for (const project of this.store.projects()) {
      const ref = project.links[provider];
      if (ref && project.owner !== null && project.owner !== except) owners.set(ref, { id: project.owner, name: names.get(project.owner) ?? project.owner });
    }
    return owners;
  }
  /** The default provider for new contacts and project picks: the first enabled. */
  primaryProvider(): ProviderId { return this.store.settings().providers[0] ?? ''; }
  /** Waits until all queued command dispatches and bridge deliveries have completed. */
  async idle(): Promise<void> {
    while (this.contactTasks.size > 0) await Promise.allSettled([...this.contactTasks.values()]);
    await this.bridge.idle();
  }
  /**
   * Takes in one message. Anything that may go to an assistant is saved before it waits behind the contact's earlier messages, also while warelay is closing
   * (WhatsApp considers it delivered and will not send it again) and while an error keeps the contact paused; it is then delivered once that is possible.
   */
  receive(incoming: IncomingMessage): Promise<void> {
    const canonical = this.store.canonicalId(incoming.contact.id);
    const owner = this.ownerId();
    const ownerChat = owner !== undefined && canonical === this.store.canonicalId(owner) && incoming.fromMe !== false;
    if (ownerChat ? this.closed : !this.store.accepts(canonical)) return Promise.resolve();
    const command = (incoming.rawText ?? incoming.text).trim().startsWith('/');
    const quoted = quotedConversation({ contact: canonical, ownerChat, quotedReplyId: incoming.quotedReplyId }, { policy: this.policy, conversations: this.conversations });
    const saved = ownerChat || command ? undefined : this.bridge.accept(quoted === undefined ? incoming : { ...incoming, conversation: quoted });
    const previous = this.contactTasks.get(canonical) ?? Promise.resolve();
    const task = Promise.all([previous, saved])
      .then(() => this.dispatch(incoming, canonical, ownerChat))
      .catch(error => { this.bridge.hold(incoming); this.log(`Message handling failed for ${incoming.contact.name}: ${message(error)}`); })
      .finally(() => { if (this.contactTasks.get(canonical) === task) this.contactTasks.delete(canonical); });
    this.contactTasks.set(canonical, task);
    return task;
  }
  private async dispatch(incoming: IncomingMessage, canonical: ContactId, ownerChat: boolean): Promise<void> {
    await this.bridge.contactIdle(canonical);
    if (this.closed || (!ownerChat && this.store.route(canonical)?.enabled !== true)) { this.bridge.hold(incoming); return; }
    const info = { contactId: canonical, name: incoming.contact.name };
    const raw = (incoming.rawText ?? incoming.text).trim();
    this.emit('event', { t: Date.now(), ...info, type: 'message_in', messageId: incoming.id, chars: raw.length, attachments: incoming.attachments.length, owner: ownerChat });
    const ctx: CommandContext = {
      contact: canonical,
      ownerChat,
      text: incoming.rawText ?? incoming.text,
      quotedReplyId: incoming.quotedReplyId,
      now: Date.now(),
    };
    const outcome = await handleCommand(ctx, {
      policy: this.policy,
      conversations: this.conversations,
      projects: this.projects,
      admin: this.admin,
      models: this.models,
    }, this.menus);
    if (outcome.kind === 'reply') {
      await this.bridge.discard(incoming);
      if (raw.startsWith('/') || ownerChat) this.emit('event', { t: Date.now(), ...info, type: 'command', command: raw.split(/\s+/)[0]!.slice(0, 40), ok: true });
      await this.channel.sendReply(incoming.contact.id, [{ type: 'markdown', text: outcome.text }]);
      this.emit('change');
      return;
    }
    this.bridge.receive(outcome.conversation === undefined ? incoming : { ...incoming, conversation: outcome.conversation });
  }
  /** Tells an enabled contact that a photo it sent never reached the assistant. */
  async photoLost(contact: Contact, reason: 'unavailable' | 'too-large'): Promise<void> {
    if (!this.store.route(contact.id)?.enabled || !this.store.isRunning()) return;
    const text = reason === 'too-large' ? 'A photo you sent is too large for me to forward. Please send a smaller one.' : 'I could not download a photo you sent. Please send it again.';
    try { await this.channel.sendReply(contact.id, [{ type: 'markdown', text }]); }
    catch (error) { this.log(`Could not tell ${contact.name} about the lost photo: ${message(error)}`); }
  }
  async linkIdentity(alias: IdentityAlias): Promise<void> {
    await this.store.linkIdentity(alias);
    this.emit('change');
  }
  setChannelStatus(status: string): void {
    this.channelStatus = status;
    if (status.startsWith('failed:') || status === 'logged-out') this.bridge.disarm();
    this.log(`${this.metadata.channelName}: ${status}`);
  }
  snapshot(): ApplicationSnapshot {
    const routes = this.store.routes();
    const contacts = this.channel.contacts();
    const chats = this.channel.chats();
    const directory = new Map<string, Contact>();
    for (const route of routes) directory.set(route.contactId, { id: route.contactId, name: route.name });
    for (const chat of chats) directory.set(chat.id, { id: chat.id, name: chat.name });
    for (const contact of contacts) directory.set(contact.id, contact);
    return {
      routes, contacts, directory: [...directory.values()].sort((a, b) => a.name.localeCompare(b.name)),
      chats, armed: this.bridge.isArmed(),
      channelStatus: this.channelStatus, assistantStatus: this.assistantStatus,
      assistant: this.assistantView(),
    };
  }
  private assistantView(): AssistantView {
    const settings = this.store.settings();
    return { ...settings, providerViews: settings.providers.map(id => ({ id, name: providerName(id), limitedUntil: this.store.limitedUntil(id) })) };
  }
  /** Chooses the enabled assistants (first = default for contacts that have not chosen) and how often a send that did not leave is retried before reporting failure. */
  async setAssistantSettings(settings: AssistantSettings): Promise<void> {
    await this.store.setSettings(settings);
    this.log(`Assistants: ${this.assistantName()}; ${settings.retriesBeforeFallback} retr${settings.retriesBeforeFallback === 1 ? 'y' : 'ies'} before reporting failure. Contacts keep their saved conversation on each one. Any pause on an assistant is cleared.`);
  }
  /**
   * Self-healing watchdog. Forwarding the user asked for (the saved running flag) must not stay off because a dependency blipped: whenever it is
   * disarmed, whether BrowserOS was unreachable at launch, the channel failed, or an unexpected error stopped the bridge, it resumes on its own
   * with backoff from 15s to 5min. Only a logged-out channel is left alone, since it needs a human to scan a QR code. Explicit pause() clears the flag.
   */
  private watch(failures = 0): void {
    if (this.closed) return;
    const delay = Math.min(15_000 * 2 ** failures, 300_000);
    this.healTimer = setTimeout(() => void this.heal(failures), delay);
    this.healTimer.unref();
  }
  private async heal(failures: number): Promise<void> {
    this.healTimer = undefined;
    if (this.closed) return;
    const needed = this.store.isRunning() && !this.bridge.isArmed() && !this.resumeAttempt && this.channelStatus !== 'logged-out' && this.store.routes().some(route => route.enabled);
    if (!needed) return this.watch(0);
    this.log('Forwarding is enabled but stopped. Repairing the connections and resuming on its own.');
    try { await this.resume(); this.watch(0); }
    catch (error) { this.log(`Repair attempt failed: ${message(error)} Trying again automatically.`); this.watch(failures + 1); }
  }
  private schedulePageCheck(delay: number): void {
    if (this.closed) return;
    this.checkTimer = setTimeout(() => void this.checkPages().finally(() => this.schedulePageCheck(PAGE_CHECK_EVERY_MS)), delay);
    this.checkTimer.unref();
  }
  /**
   * Tries every enabled assistant's page without sending anything, so the owner hears that a site changed before a contact runs into it. Each problem is told once
   * until it changes or goes away. A page that could not be tried (the browser is closed) is only logged: delivery already reports that.
   */
  async checkPages(): Promise<void> {
    for (const provider of this.store.settings().providers) {
      if (this.closed || !this.bridge.isArmed()) return;
      if (this.store.limitedUntil(provider) !== null) continue;
      const name = providerName(provider);
      const latest = this.store.routes().flatMap(route => route.conversations).filter(conversation => conversation.refs[provider] !== undefined).sort((a, b) => b.startedAt - a.startedAt)[0];
      try {
        const problem = await this.assistant.check(provider, latest?.refs[provider] ?? null, this.checkAbort.signal);
        const before = this.pageProblems.get(provider);
        if (problem === null) { this.pageProblems.delete(provider); this.log(`Page check: ${name} works.`); continue; }
        this.pageProblems.set(provider, problem);
        this.log(`Page check: ${name}'s page changed: ${problem}.`);
        if (problem !== before) await this.notifyOwner(`Warelay alert: ${name}'s page changed: ${problem}. Messages to ${name} may not be answered. Sign in there if it is signed out, or update warelay.`);
      } catch (error) { if (!this.closed) this.log(`Page check: ${name} could not be tried (${message(error)}).`); }
    }
  }
  async restore(): Promise<void> {
    this.watch();
    this.schedulePageCheck(FIRST_PAGE_CHECK_MS);
    if (this.store.isRunning() && this.store.routes().some(route => route.enabled)) {
      this.log(`Restoring saved forwarding sessions and their ${this.assistantName()} conversations.`);
      await this.resume();
    } else {
      if (this.channel.hasSavedSession()) this.login();
      this.log('Saved contacts and sessions loaded. Enable a contact to start forwarding.');
    }
  }
  login(): void {
    if (this.closed) return;
    const { channelName } = this.metadata;
    if (this.channelAttempt || this.channelStatus === 'open') {
      this.log(`${channelName} is already ${this.channelStatus === 'open' ? 'connected using your saved login' : 'connecting'}.`);
      return;
    }
    this.channelStatus = 'connecting';
    this.emit('change');
    this.channelAttempt = this.channel.start().catch(error => {
      this.channelStatus = 'failed';
      this.bridge.disarm();
      this.log(`${channelName} connection failed: ${message(error)}`);
    }).finally(() => { this.channelAttempt = null; this.emit('change'); });
  }
  async checkBrowser(): Promise<void> {
    if (this.assistantAttempt) return this.assistantAttempt;
    this.assistantStatus = 'connecting'; this.emit('change');
    this.assistantAttempt = this.assistant.start().then(() => {
      this.assistantStatus = 'connected';
    }).catch(error => { this.assistantStatus = 'failed'; throw error; }).finally(() => {
      this.assistantAttempt = null; this.emit('change');
    });
    return this.assistantAttempt;
  }
  async resume(): Promise<void> {
    if (this.closed) return;
    if (this.resumeAttempt) return this.resumeAttempt;
    if (!this.store.routes().some(route => route.enabled)) throw new Error('Enable a contact for forwarding first.');
    const generation = ++this.generation;
    this.resumeAttempt = (async () => {
      await this.checkBrowser();
      if (this.closed || generation !== this.generation) return;
      await this.store.setRunning(true);
      if (this.closed || generation !== this.generation) return;
      this.login(); this.bridge.arm(); this.bridge.replay(); this.log('Forwarding active for enabled sessions.');
    })().finally(() => { this.resumeAttempt = null; this.emit('change'); });
    return this.resumeAttempt;
  }
  async pause(): Promise<void> {
    this.generation++; this.bridge.disarm();
    await this.store.setRunning(false);
    this.log(`All forwarding paused. Saved contacts and ${this.assistantName()} conversation references are unchanged.`);
  }
  async toggle(contact: Contact): Promise<void> {
    await this.setContactEnabled(contact, !this.store.route(contact.id)?.enabled);
  }
  /** Idempotent desired state: repeating a request that already holds changes nothing and does not resume forwarding. */
  async setContactEnabled(contact: Contact, enabled: boolean): Promise<void> {
    const route = this.store.route(contact.id);
    if (enabled) {
      if (route?.enabled) { this.log(`${route.name} is already enabled.`); return; }
      await this.store.enable(contact);
      this.log(`Enabled ${contact.name}. Incoming text will be shared with ${this.assistantName()} and its reply sent back automatically.`);
      await this.resume();
    } else {
      if (!route?.enabled) { this.log(`${contact.name} is already paused.`); return; }
      await this.store.pause(contact.id);
      this.log(`Paused ${route.name}. The ${this.assistantName()} conversation is retained.`);
    }
    this.emit('change');
  }
  /**
   * Resolves a direct contact through the messaging adapter without changing any saved state. The display name keeps the directory
   * priority: channel contacts, then recent chats, then the saved route's name, and only then the resolver's own fallback.
   */
  resolveContact(input: string): Contact {
    const resolved = this.channel.resolveContact(input);
    const id = this.store.canonicalId(resolved.id);
    const known = (list: Contact[]): Contact | undefined => list.find(item => item.id === id || item.id === resolved.id);
    const name = known(this.channel.contacts())?.name ?? known(this.channel.chats())?.name ?? this.store.route(id)?.name ?? resolved.name;
    return { id, name };
  }
  /** Resolves a direct contact, then enables it unless it already is. */
  async addContact(input: string): Promise<Contact> {
    const contact = this.resolveContact(input);
    await this.setContactEnabled(contact, true);
    return contact;
  }
  /**
   * Project picker catalog of one provider (the primary by default). Single-flight per provider; the adapter owns an independent connection, so this never touches the delivery assistant session or the channel.
   * Cancellation is explicit: the shared read has its own controller. A caller's `signal` rejects that caller when it aborts; the read itself is cancelled only
   * once every signalled caller has left (callers without a signal keep it alive) or when the application closes. Cancelling the last interested caller
   * resolves only after the adapter has drained its cleanup.
   */
  listProjects(provider: ProviderId = this.primaryProvider(), signal?: AbortSignal): Promise<Project[]> {
    if (this.closed) return Promise.reject(new Error('warelay is closing.'));
    let catalog = this.catalogs.get(provider);
    if (!catalog) this.catalogs.set(provider, catalog = new SingleFlight<Project[]>());
    return catalog.join(async shared => (await this.assistant.listProjects(provider, shared)).map(project => ({ ...project })), signal);
  }
  /** Assigns or clears a project on one provider: the one the reference points at, else `provider`, else the primary. */
  async setProject(contact: Contact, ref: string | null, provider?: ProviderId): Promise<void> {
    const target = provider ?? (ref === null ? undefined : providerOfRef(ref)) ?? this.primaryProvider();
    const assistantName = providerName(target);
    const before = this.projectRef(this.store.route(contact.id), target);
    await this.store.setProject(contact, target, ref);
    const route = this.store.route(contact.id);
    const now = this.projectRef(route, target);
    const state = route?.enabled ? 'It stays enabled' : 'It stays paused';
    if (now === before) this.log(`${contact.name} already has ${before === null ? `no ${assistantName} project` : `that ${assistantName} project`}; nothing changed. ${state}.`);
    else if (now === null) this.log(`Cleared the ${assistantName} project for ${contact.name}; its saved conversation link was dropped and its next message starts a new conversation. ${state}.`);
    else this.log(`Assigned a ${assistantName} project to ${contact.name}; any earlier conversation link was dropped and its next message starts a new conversation there. ${state}. Use a project with project-only memory.`);
  }
  async setConversationTtl(contact: Contact, minutes: number | null): Promise<void> {
    await this.store.setConversationTtl(contact, minutes);
    const assistantName = this.assistantName();
    this.log(minutes === null ? `${contact.name}'s ${assistantName} conversation will never expire.` : `${contact.name}'s ${assistantName} conversation now expires ${minutes} minute${minutes === 1 ? '' : 's'} after it started, checked at its next message.`);
  }
  /** Single-flight: concurrent callers wait for the same shutdown. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true; this.generation++; this.bridge.drain();
      clearTimeout(this.healTimer); clearTimeout(this.checkTimer); this.checkAbort.abort(new Error('warelay is closing.'));
      for (const catalog of this.catalogs.values()) catalog.cancel(new Error('warelay is closing.'));
      await this.resumeAttempt?.catch(() => undefined);
      await this.assistantAttempt?.catch(() => undefined);
      await Promise.all([...this.catalogs.values()].map(catalog => catalog.drained()));
      await this.idle();
      this.services.stop?.();
      await Promise.allSettled([this.channel.stop(), this.assistant.stop()]);
      // Stopping the channel hands over what it had already received; those messages must be on disk before the process ends.
      await this.idle();
    })();
    return this.closing;
  }
}
