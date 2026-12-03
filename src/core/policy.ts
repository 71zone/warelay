import { z } from 'zod';
import {
  CAPABILITIES, OWNER_ONLY_CAPABILITIES,
  type Capability, type ContactId, type Outcome, type PolicyPort,
} from './ports.js';

export const POLICY_FILE = 'policy.json';

const DEFAULT_PROJECT_QUOTA = 5;
const DEFAULT_CREATIONS_PER_HOUR = 3;

const capabilitySchema = z.enum(CAPABILITIES);
const countSchema = z.number().int().min(0);

const policyDocumentSchema = z.looseObject({
  version: z.literal(1),
  defaults: z.looseObject({
    role: z.string(),
    projectQuota: countSchema.default(DEFAULT_PROJECT_QUOTA),
    projectCreationsPerHour: countSchema.default(DEFAULT_CREATIONS_PER_HOUR),
  }),
  roles: z.record(z.string(), z.looseObject({
    extends: z.string().optional(),
    allow: z.array(capabilitySchema),
  })),
  contacts: z.record(z.string(), z.looseObject({
    role: z.string().optional(),
    projectQuota: countSchema.optional(),
    projectCreationsPerHour: countSchema.optional(),
    allow: z.array(capabilitySchema).optional(),
    deny: z.array(capabilitySchema).optional(),
  })).default({}),
});
type PolicyDocument = z.infer<typeof policyDocumentSchema>;

export interface RoleSummary {
  name: string;
  extends: string | null;
  /** Capabilities a contact in this role holds; owner-only ones never appear. */
  capabilities: readonly Capability[];
}

export interface ContactPolicySummary {
  role: string;
  capabilities: readonly Capability[];
  projectQuota: number;
  projectCreationsPerHour: number;
}

export interface Policy extends PolicyPort {
  roles(): readonly RoleSummary[];
  summary(contact: ContactId): ContactPolicySummary;
}

export type PolicyEdit =
  | { kind: 'role'; contact: ContactId; role: string }
  | { kind: 'capability'; contact: ContactId; capability: Capability; allowed: boolean }
  | { kind: 'quota'; contact: ContactId; quota: number };

const DEFAULT_DOCUMENT = {
  version: 1,
  defaults: { role: 'guest', projectQuota: DEFAULT_PROJECT_QUOTA, projectCreationsPerHour: DEFAULT_CREATIONS_PER_HOUR },
  roles: {
    guest: { allow: ['chat', 'media', 'model.choose'] },
    member: { extends: 'guest', allow: ['conversation.new', 'conversation.list', 'conversation.switch'] },
    trusted: { extends: 'member', allow: ['project.list', 'project.create', 'project.switch', 'status'] },
  },
  contacts: {},
};

/** The text written to a new `policy.json`. */
export function defaultPolicyText(): string {
  return JSON.stringify(DEFAULT_DOCUMENT, null, 2) + '\n';
}

function isOwnerOnly(capability: Capability): boolean {
  return OWNER_ONLY_CAPABILITIES.includes(capability);
}

function describeIssue(issue: z.core.$ZodIssue): string {
  const where = issue.path.length > 0 ? issue.path.map(String).join('.') : 'policy';
  return `${where}: ${issue.message}`;
}

function firstCycle(parents: ReadonlyMap<string, string | undefined>): string | null {
  for (const start of parents.keys()) {
    const seen = new Set<string>();
    for (let name: string | undefined = start; name !== undefined; name = parents.get(name)) {
      if (seen.has(name)) return name;
      seen.add(name);
    }
  }
  return null;
}

function checkReferences(document: PolicyDocument): string | null {
  const roles = new Map(Object.entries(document.roles));
  const parents = new Map<string, string | undefined>();
  for (const [name, role] of roles) {
    if (role.extends !== undefined && !roles.has(role.extends)) return `roles.${name}.extends: unknown role "${role.extends}"`;
    parents.set(name, role.extends);
  }
  const cycle = firstCycle(parents);
  if (cycle !== null) return `roles.${cycle}.extends: roles cannot extend each other in a cycle`;
  if (!roles.has(document.defaults.role)) return `defaults.role: unknown role "${document.defaults.role}"`;
  for (const [contact, entry] of Object.entries(document.contacts)) {
    if (entry.role !== undefined && !roles.has(entry.role)) return `contacts.${contact}.role: unknown role "${entry.role}"`;
  }
  return null;
}

function compile(document: PolicyDocument): Policy {
  const roles = new Map(Object.entries(document.roles));
  const grants = new Map<string, ReadonlySet<Capability>>();
  const grantsOf = (name: string): ReadonlySet<Capability> => {
    const known = grants.get(name);
    if (known) return known;
    const role = roles.get(name);
    const set = new Set<Capability>(role?.extends === undefined ? [] : grantsOf(role.extends));
    for (const capability of role?.allow ?? []) if (!isOwnerOnly(capability)) set.add(capability);
    grants.set(name, set);
    return set;
  };
  const contacts = new Map(Object.entries(document.contacts));

  function summary(contact: ContactId): ContactPolicySummary {
    const entry = contacts.get(contact);
    const role = entry?.role ?? document.defaults.role;
    const effective = new Set(grantsOf(role));
    for (const capability of entry?.allow ?? []) if (!isOwnerOnly(capability)) effective.add(capability);
    for (const capability of entry?.deny ?? []) effective.delete(capability);
    return {
      role,
      capabilities: CAPABILITIES.filter(capability => effective.has(capability)),
      projectQuota: entry?.projectQuota ?? document.defaults.projectQuota,
      projectCreationsPerHour: entry?.projectCreationsPerHour ?? document.defaults.projectCreationsPerHour,
    };
  }

  return {
    can: (contact, capability, ownerChat = false) => ownerChat || (!isOwnerOnly(capability) && summary(contact).capabilities.includes(capability)),
    projectQuota: contact => summary(contact).projectQuota,
    projectCreationsPerHour: contact => summary(contact).projectCreationsPerHour,
    summary,
    roles: () => [...roles].map(([name, role]) => ({
      name,
      extends: role.extends ?? null,
      capabilities: CAPABILITIES.filter(capability => grantsOf(name).has(capability)),
    })),
  };
}

/** The policy in force while no valid file has been read: contacts may do nothing, the owner's chat still works. */
export const DENY_ALL_POLICY: Policy = {
  can: (_contact, _capability, ownerChat = false) => ownerChat,
  projectQuota: () => 0,
  projectCreationsPerHour: () => 0,
  summary: () => ({ role: 'none', capabilities: [], projectQuota: 0, projectCreationsPerHour: 0 }),
  roles: () => [],
};

function parseDocument(text: string): Outcome<PolicyDocument> {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (error) { return { ok: false, reason: `policy.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }; }
  const parsed = policyDocumentSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: describeIssue(parsed.error.issues[0] ?? { code: 'custom', path: [], message: 'invalid policy', input: raw }) };
  const invalid = checkReferences(parsed.data);
  return invalid === null ? { ok: true, value: parsed.data } : { ok: false, reason: invalid };
}

/** Validates the text of a policy file and compiles it. */
export function parsePolicy(text: string): Outcome<Policy> {
  const document = parseDocument(text);
  return document.ok ? { ok: true, value: compile(document.value) } : document;
}

function indentOf(text: string): string | number {
  return /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? 2;
}

type ContactEntry = PolicyDocument['contacts'][string];

/**
 * Applies one owner edit to the text of a valid policy file and returns the new text. Unknown fields survive, the
 * indentation of the file is kept, and the result is validated again, so an edit can never produce an invalid file.
 */
export function editPolicy(text: string, edit: PolicyEdit): Outcome<string> {
  const current = parseDocument(text);
  if (!current.ok) return { ok: false, reason: `policy.json is invalid, fix it first: ${current.reason}` };
  if (edit.contact === '' || edit.contact === '__proto__') return { ok: false, reason: 'That contact id is not valid.' };
  if (edit.kind === 'role' && !Object.hasOwn(current.value.roles, edit.role)) return { ok: false, reason: `Unknown role "${edit.role}".` };
  if (edit.kind === 'capability' && isOwnerOnly(edit.capability)) return { ok: false, reason: `"${edit.capability}" cannot be granted to a contact.` };
  if (edit.kind === 'quota' && !(Number.isInteger(edit.quota) && edit.quota >= 0)) return { ok: false, reason: 'The quota must be a whole number, 0 or more.' };

  // Edit the text's own parse rather than the schema's output, which would write defaults the owner never set.
  const raw = JSON.parse(text) as PolicyDocument;
  raw.contacts ??= {};
  const entry: ContactEntry = (Object.hasOwn(raw.contacts, edit.contact) ? raw.contacts[edit.contact] : undefined) ?? {};
  raw.contacts[edit.contact] = entry;

  if (edit.kind === 'role') entry.role = edit.role;
  else if (edit.kind === 'quota') entry.projectQuota = edit.quota;
  else {
    const byRole = grantedByRole(current.value, entry.role);
    const allow = (entry.allow ?? []).filter(capability => capability !== edit.capability);
    const deny = (entry.deny ?? []).filter(capability => capability !== edit.capability);
    if (edit.allowed && !byRole.has(edit.capability)) allow.push(edit.capability);
    if (!edit.allowed && byRole.has(edit.capability)) deny.push(edit.capability);
    if (allow.length > 0) entry.allow = allow; else delete entry.allow;
    if (deny.length > 0) entry.deny = deny; else delete entry.deny;
  }

  const next = JSON.stringify(raw, null, indentOf(text)) + '\n';
  const checked = parseDocument(next);
  return checked.ok ? { ok: true, value: next } : { ok: false, reason: checked.reason };
}

function grantedByRole(document: PolicyDocument, role: string | undefined): ReadonlySet<Capability> {
  const granted = new Set<Capability>();
  const roles = new Map(Object.entries(document.roles));
  // Validation already rejected unknown parents and cycles, so this walk ends.
  for (let name: string | undefined = role ?? document.defaults.role; name !== undefined; name = roles.get(name)?.extends) {
    for (const capability of roles.get(name)?.allow ?? []) granted.add(capability);
  }
  return granted;
}
