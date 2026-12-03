import type { ProviderId } from './contracts.js';

/** Canonical contact id: `Route.contactId`. The owner's control chat is not a contact; it is flagged by `CommandContext.ownerChat`. */
export type ContactId = string;

/** A failure carries a sentence that is safe to send to a WhatsApp user as is. */
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

export const CAPABILITIES = [
  'chat', 'media',
  'conversation.new', 'conversation.list', 'conversation.switch',
  'project.list', 'project.create', 'project.switch',
  'project.manage', 'assistant.choose', 'model.choose', 'status', 'admin',
] as const;
export type Capability = typeof CAPABILITIES[number];
/** Never granted to a contact; honoured only from the owner's control chat. */
export const OWNER_ONLY_CAPABILITIES: readonly Capability[] = ['project.manage', 'assistant.choose', 'admin'];

/** The single source of truth for what a contact may do, read from `policy.json`. */
export interface PolicyPort {
  /** Owner-only capabilities return true only when `ownerChat` is true. */
  can(contact: ContactId, capability: Capability, ownerChat?: boolean): boolean;
  /** Active projects a contact may own. */
  projectQuota(contact: ContactId): number;
  /** Projects a contact may create per hour. */
  projectCreationsPerHour(contact: ContactId): number;
}

export interface ConversationView {
  /** Stable per contact, never reused. */
  n: number;
  title: string | null;
  startedAt: number;
  active: boolean;
  archived: boolean;
  projectName: string | null;
}

export interface ProjectView {
  /** Stable per owner, never reused. */
  n: number;
  name: string;
  /** Owning contact id, or `null` for the warelay owner. */
  owner: ContactId | null;
  retired: boolean;
  /** The contact's default project. */
  current: boolean;
  /** Assistants with a linked workspace, and those that support projects but have none yet. */
  linked: ProviderId[];
  missing: ProviderId[];
}

export interface ConversationPort {
  /** Every conversation of the contact, active and archived, ordered by `n`. */
  list(contact: ContactId): ConversationView[];
  create(contact: ContactId, title?: string): Promise<Outcome<ConversationView>>;
  switchTo(contact: ContactId, n: number): Promise<Outcome<ConversationView>>;
  rename(contact: ContactId, title: string): Promise<Outcome<ConversationView>>;
  archive(contact: ContactId, n?: number): Promise<Outcome<ConversationView>>;
  /** The conversation a quoted warelay reply came from, so the message can be routed to it. */
  fromReply(contact: ContactId, replyMessageId: string): ConversationView | null;
}

export interface ProjectPort {
  /** Active projects the contact owns; with `all`, every project of every owner including retired ones. */
  list(contact: ContactId, options?: { all?: boolean }): ProjectView[];
  current(contact: ContactId): ProjectView | null;
  /** Creates the project and, where supported, its workspaces. Enforces the quota and the creation rate. A partial failure is still `ok`, with the failed assistants in `missing`. */
  create(contact: ContactId, name: string, forContact?: ContactId): Promise<Outcome<ProjectView>>;
  /** Makes project `n` (or none) the default and opens a new conversation in it. */
  use(contact: ContactId, n: number | null): Promise<Outcome<ProjectView | null>>;
  rename(contact: ContactId, n: number, name: string, asOwner?: boolean): Promise<Outcome<ProjectView>>;
  retire(contact: ContactId, n: number, asOwner?: boolean): Promise<Outcome<ProjectView>>;
  restore(contact: ContactId, n: number, asOwner?: boolean): Promise<Outcome<ProjectView>>;
  /** Creates the workspaces that are missing, skipping assistants that already have one. */
  retry(contact: ContactId, n?: number, asOwner?: boolean): Promise<Outcome<ProjectView>>;
  /** Owner only. */
  link(n: number, provider: ProviderId, link: string): Promise<Outcome<ProjectView>>;
  assign(n: number, contact: ContactId): Promise<Outcome<ProjectView>>;
  unassign(contact: ContactId): Promise<Outcome<null>>;
}

/** Creates a project on an assistant's website. Implemented by the browser adapters. */
export interface WorkspaceProvisioner {
  supports(provider: ProviderId): boolean;
  /** Returns the canonical project reference, in the form the adapter's `references` module stores. */
  create(provider: ProviderId, name: string): Promise<Outcome<string>>;
}

export interface ContactSummary { contactId: ContactId; name: string; enabled: boolean; role: string }

/** Owner-only operations behind the control-chat commands. */
export interface AdminPort {
  status(): string;
  contacts(): ContactSummary[];
  enable(contact: ContactId): Promise<Outcome<ContactSummary>>;
  disable(contact: ContactId): Promise<Outcome<ContactSummary>>;
  setRole(contact: ContactId, role: string): Promise<Outcome<ContactSummary>>;
  setCapability(contact: ContactId, capability: Capability, allowed: boolean): Promise<Outcome<ContactSummary>>;
  setQuota(contact: ContactId, quota: number): Promise<Outcome<ContactSummary>>;
  setTtl(contact: ContactId, minutes: number | null): Promise<Outcome<ContactSummary>>;
  /** Resolves a contact by name or number; ambiguity is a failure. */
  resolveContact(query: string): Outcome<ContactId>;
}

export interface CommandContext {
  contact: ContactId;
  /** True only for a message the owner sent in their own "Message yourself" chat. */
  ownerChat: boolean;
  text: string;
  /** Message id of a warelay reply the message quotes, if any. */
  quotedReplyId?: string;
  now: number;
}

/** What to do with an incoming message after command handling. */
export type CommandOutcome =
  | { kind: 'forward'; conversation?: number }
  | { kind: 'reply'; text: string };

export interface ModelView {
  /** 1-based position in the enabled assistants list. */
  n: number;
  id: ProviderId;
  name: string;
  current: boolean;
  /** Epoch ms until which this assistant is paused, or null when available. */
  limitedUntil: number | null;
}

export interface ModelChoice {
  model: ModelView;
  changed: boolean;
}

export interface ModelPort {
  list(contact: ContactId): ModelView[];
  choose(contact: ContactId, query: string): Promise<Outcome<ModelChoice>>;
}

export interface CommandServices { policy: PolicyPort; conversations: ConversationPort; projects: ProjectPort; admin: AdminPort; models: ModelPort }
