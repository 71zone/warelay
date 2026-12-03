import type { ContactId, ConversationPort, ConversationView, Outcome } from './ports.js';
import { MAX_NAME_CHARS, StateRuleError, tidyName, type Conversation, type RoutingState } from './state.js';

/** Runs a state change and turns a refused one into a failure a WhatsApp user can read; any other error is a fault and is rethrown. */
export async function attempt<T>(change: () => Promise<T>): Promise<Outcome<T>> {
  try { return { ok: true, value: await change() }; }
  catch (error) {
    if (error instanceof StateRuleError) return { ok: false, reason: error.message };
    throw error;
  }
}

/**
 * A contact's conversations: one active at most, the rest archived but listed and reopenable. Pure of WhatsApp and BrowserOS; a conversation command
 * only changes saved state, so the caller decides when it may run (never in the middle of a delivery).
 */
export class ConversationService implements ConversationPort {
  constructor(private readonly state: RoutingState) {}

  /** Names of the projects the contact owns; a project that moved to someone else is not named to it. */
  private ownNames(contact: ContactId): Map<string, string> {
    const owner = this.state.canonicalId(contact);
    return new Map(this.state.projects().filter(project => project.owner === owner).map(project => [project.id, project.name]));
  }
  private view(conversation: Conversation, names: ReadonlyMap<string, string>): ConversationView {
    return {
      n: conversation.n, title: conversation.title, startedAt: conversation.startedAt,
      active: conversation.state === 'active', archived: conversation.state === 'archived',
      projectName: conversation.projectId === null ? null : names.get(conversation.projectId) ?? null,
    };
  }
  private one(contact: ContactId, conversation: Conversation): ConversationView { return this.view(conversation, this.ownNames(contact)); }

  list(contact: ContactId): ConversationView[] {
    const names = this.ownNames(contact);
    return [...this.state.route(contact)?.conversations ?? []].sort((a, b) => a.n - b.n).map(conversation => this.view(conversation, names));
  }

  create(contact: ContactId, title?: string): Promise<Outcome<ConversationView>> {
    const clean = title === undefined ? null : tidyName(title) || null;
    if (clean !== null && clean.length > MAX_NAME_CHARS) return Promise.resolve({ ok: false, reason: `A title can have at most ${MAX_NAME_CHARS} characters.` });
    return attempt(async () => this.one(contact, await this.state.startConversation(contact, clean)));
  }

  switchTo(contact: ContactId, n: number): Promise<Outcome<ConversationView>> {
    return attempt(async () => this.one(contact, await this.state.activateConversation(contact, n)));
  }

  rename(contact: ContactId, title: string): Promise<Outcome<ConversationView>> {
    const clean = tidyName(title);
    if (clean.length === 0) return Promise.resolve({ ok: false, reason: 'A conversation needs a title.' });
    if (clean.length > MAX_NAME_CHARS) return Promise.resolve({ ok: false, reason: `A title can have at most ${MAX_NAME_CHARS} characters.` });
    return attempt(async () => this.one(contact, await this.state.renameConversation(contact, clean)));
  }

  async archive(contact: ContactId, n?: number): Promise<Outcome<ConversationView>> {
    const outcome = await attempt(() => this.state.archiveConversation(contact, n));
    if (!outcome.ok) return outcome;
    if (outcome.value === null) return { ok: false, reason: `Conversation ${n} is already archived.` };
    return { ok: true, value: this.one(contact, outcome.value) };
  }

  fromReply(contact: ContactId, replyMessageId: string): ConversationView | null {
    const conversation = this.state.conversationOfReply(contact, replyMessageId);
    return conversation ? this.one(contact, conversation) : null;
  }
}
