import type { ApplicationSnapshot } from './application.js';
import type { Contact } from './contracts.js';
import type { ContactPolicySummary, RoleSummary } from './policy.js';
import type { AdminPort, Capability, ContactId, ContactSummary, Outcome, PolicyPort } from './ports.js';
import type { RoutingState } from './state.js';

export interface AdminApplication {
  readonly metadata: { channelName: string };
  snapshot(): ApplicationSnapshot;
  resolveContact(input: string): Contact;
  setContactEnabled(contact: Contact, enabled: boolean): Promise<void>;
  setConversationTtl(contact: Contact, minutes: number | null): Promise<void>;
}

export interface AdminPolicyPort extends PolicyPort {
  roles?(): readonly RoleSummary[];
  summary?(contact: ContactId): ContactPolicySummary;
  error?(): string | null;
  setRole?(contact: ContactId, role: string): Promise<Outcome<void>>;
  setCapability?(contact: ContactId, capability: Capability, allowed: boolean): Promise<Outcome<void>>;
  setQuota?(contact: ContactId, quota: number): Promise<Outcome<void>>;
}

export interface AdminDeps {
  application: AdminApplication;
  store: RoutingState;
  policy: AdminPolicyPort;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Owner-only operations behind the control-chat commands, backed by Application, RoutingState and PolicyStore. */
export function createAdmin({ application, store, policy }: AdminDeps): AdminPort {
  function contactOf(contact: ContactId): Contact {
    const id = store.canonicalId(contact);
    const route = store.route(id);
    if (route) return { id, name: route.name };
    const listed = application.snapshot().directory.find(item => store.canonicalId(item.id) === id);
    return { id, name: listed?.name || `+${id.split('@')[0] || id}` };
  }

  function summaryOf(contact: ContactId): ContactSummary {
    const id = store.canonicalId(contact);
    const route = store.route(id);
    const listed = route ? undefined : application.snapshot().directory.find(item => store.canonicalId(item.id) === id);
    return {
      contactId: id,
      name: route?.name ?? listed?.name ?? (id.split('@')[0] || id),
      enabled: route?.enabled === true,
      role: policy.summary?.(id).role ?? 'custom',
    };
  }

  return {
    status(): string {
      const snapshot = application.snapshot();
      const now = Date.now();
      const assistants = snapshot.assistant.providerViews.map(view => {
        if (view.limitedUntil !== null && view.limitedUntil > now) {
          const minutes = Math.max(1, Math.ceil((view.limitedUntil - now) / 60_000));
          return `${view.name} (paused ${minutes}m)`;
        }
        return view.name;
      }).join(', ');
      const enabledCount = snapshot.routes.filter(route => route.enabled).length;
      const activeProjects = store.projects().filter(project => !project.retired).length;
      const lines = [
        `${application.metadata.channelName}: ${snapshot.channelStatus} | Forwarding: ${snapshot.armed ? 'active' : 'paused'}`,
        `Assistants: ${assistants || 'none'} (${snapshot.assistantStatus})`,
        `Contacts: ${enabledCount} enabled, ${snapshot.routes.length} total | Projects: ${activeProjects} active`,
      ];
      const policyError = policy.error?.();
      if (policyError) lines.push(`Policy warning: ${policyError}`);
      return lines.join('\n');
    },

    contacts(): ContactSummary[] {
      return store.routes()
        .map(route => ({
          contactId: route.contactId,
          name: route.name,
          enabled: route.enabled,
          role: policy.summary?.(route.contactId).role ?? 'custom',
        }))
        .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name) || a.contactId.localeCompare(b.contactId));
    },

    async enable(contact): Promise<Outcome<ContactSummary>> {
      const target = contactOf(contact);
      const wasEnabled = store.route(target.id)?.enabled === true;
      try {
        await application.setContactEnabled(target, true);
        return { ok: true, value: summaryOf(target.id) };
      } catch (error) {
        const nowEnabled = store.route(target.id)?.enabled === true;
        if (!wasEnabled && nowEnabled) {
          return { ok: false, reason: `Enabled ${target.name}, but forwarding could not resume: ${errorText(error)}` };
        }
        return { ok: false, reason: errorText(error) };
      }
    },

    async disable(contact): Promise<Outcome<ContactSummary>> {
      const target = contactOf(contact);
      try {
        await application.setContactEnabled(target, false);
        return { ok: true, value: summaryOf(target.id) };
      } catch (error) {
        return { ok: false, reason: errorText(error) };
      }
    },

    async setRole(contact, role): Promise<Outcome<ContactSummary>> {
      if (!policy.setRole) return { ok: false, reason: 'Policy editing is not available.' };
      const id = store.canonicalId(contact);
      const result = await policy.setRole(id, role);
      return result.ok ? { ok: true, value: summaryOf(id) } : result;
    },

    async setCapability(contact, capability, allowed): Promise<Outcome<ContactSummary>> {
      if (!policy.setCapability) return { ok: false, reason: 'Policy editing is not available.' };
      const id = store.canonicalId(contact);
      const result = await policy.setCapability(id, capability, allowed);
      return result.ok ? { ok: true, value: summaryOf(id) } : result;
    },

    async setQuota(contact, quota): Promise<Outcome<ContactSummary>> {
      if (!policy.setQuota) return { ok: false, reason: 'Policy editing is not available.' };
      const id = store.canonicalId(contact);
      const result = await policy.setQuota(id, quota);
      return result.ok ? { ok: true, value: summaryOf(id) } : result;
    },

    async setTtl(contact, minutes): Promise<Outcome<ContactSummary>> {
      const target = contactOf(contact);
      try {
        await application.setConversationTtl(target, minutes);
        return { ok: true, value: summaryOf(target.id) };
      } catch (error) {
        return { ok: false, reason: errorText(error) };
      }
    },

    resolveContact(query): Outcome<ContactId> {
      const trimmed = query.trim();
      if (!trimmed) return { ok: false, reason: 'Enter a contact name or phone number.' };
      try {
        return { ok: true, value: application.resolveContact(trimmed).id };
      } catch {
        // Not a phone number or JID; search the directory by exact name then unique prefix.
      }
      const byId = new Map<string, Contact>();
      for (const item of application.snapshot().directory) {
        const id = store.canonicalId(item.id);
        if (!byId.has(id)) byId.set(id, { id, name: item.name });
      }
      const wanted = trimmed.toLowerCase();
      const items = [...byId.values()];
      const exact = items.filter(item => item.name.trim().toLowerCase() === wanted);
      const pool = exact.length > 0 ? exact : items.filter(item => item.name.trim().toLowerCase().startsWith(wanted));
      if (pool.length === 1 && pool[0]) return { ok: true, value: pool[0].id };
      if (pool.length > 1) return { ok: false, reason: `More than one contact matches "${trimmed}". Use a full name or phone number.` };
      return { ok: false, reason: `No contact "${trimmed}". Enter a saved name or full international number.` };
    },
  };
}
