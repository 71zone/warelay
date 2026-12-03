import type { ProviderId } from './contracts.js';
import { attempt } from './conversations.js';
import type { ContactId, Outcome, PolicyPort, ProjectPort, ProjectView, WorkspaceProvisioner } from './ports.js';
import { StateRuleError, projectNameProblem, tidyName, type ProjectRecord, type RoutingState } from './state.js';

const HOUR_MS = 3_600_000;

export interface ProjectServiceOptions {
  /** The warelay owner's contact id (or dynamic lookup). Projects of that chat are the owner's own (stored with no contact owner) and are not subject to quota or creation rate. */
  ownerContact?: ContactId | (() => ContactId | null | undefined);
  now?: () => number;
}

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

/**
 * Projects, with the rules around them: names, a quota of active projects, a creation rate, one owner each, and a workspace per assistant created
 * through the provisioner. A contact only ever resolves the projects it owns; `asOwner` (and `link`, `assign`) reach every project. Pure of WhatsApp and BrowserOS.
 */
export class ProjectService implements ProjectPort {
  private readonly creations = new Map<ContactId, number[]>();
  private readonly provisioning = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly state: RoutingState, private readonly provisioner: WorkspaceProvisioner, private readonly policy: PolicyPort, private readonly options: ProjectServiceOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  /** The owner a contact's projects are stored under: null for the warelay owner. */
  private ownerKey(contact: ContactId): ContactId | null {
    const id = this.state.canonicalId(contact);
    const owner = typeof this.options.ownerContact === 'function' ? this.options.ownerContact() : this.options.ownerContact;
    return owner !== undefined && owner !== null && id === this.state.canonicalId(owner) ? null : id;
  }

  private view(project: ProjectRecord, contact: ContactId | null): ProjectView {
    const providers = this.state.settings().providers;
    const linked = Object.keys(project.links);
    return {
      n: project.n, name: project.name, owner: project.owner, retired: project.retired,
      current: contact !== null && this.state.route(contact)?.defaultProjectId === project.id,
      linked, missing: providers.filter(provider => !project.links[provider] && this.provisioner.supports(provider)),
    };
  }

  /** The contact's own project `n`, active or retired; with `asOwner` any project, the warelay owner's own first. */
  private resolve(contact: ContactId | null, n: number, asOwner: boolean): Outcome<ProjectRecord> {
    const projects = this.state.projects();
    if (!asOwner && contact !== null) {
      const owner = this.ownerKey(contact);
      const own = projects.find(project => project.owner === owner && project.n === n);
      return own ? { ok: true, value: own } : fail(`You have no project ${n}.`);
    }
    const matches = projects.filter(project => project.n === n);
    const own = matches.filter(project => project.owner === null);
    const pool = own.length > 0 ? own : matches;
    if (pool.length === 0) return fail(`There is no project ${n}.`);
    if (pool.length > 1) return fail(`Several projects are numbered ${n}. Assign one to a contact or rename it first.`);
    return { ok: true, value: pool[0]! };
  }

  list(contact: ContactId, options?: { all?: boolean }): ProjectView[] {
    const owner = this.ownerKey(contact);
    const projects = this.state.projects()
      .filter(project => options?.all === true || (project.owner === owner && !project.retired))
      .sort((a, b) => (a.owner ?? '').localeCompare(b.owner ?? '') || a.n - b.n);
    return projects.map(project => this.view(project, contact));
  }

  current(contact: ContactId): ProjectView | null {
    const id = this.state.route(contact)?.defaultProjectId;
    const project = id === undefined || id === null ? undefined : this.state.projects().find(item => item.id === id);
    return project ? this.view(project, contact) : null;
  }

  private activeCount(owner: ContactId | null): number {
    return this.state.projects().filter(project => project.owner === owner && !project.retired).length;
  }
  private quotaProblem(contact: ContactId, owner: ContactId | null): string | null {
    const quota = this.policy.projectQuota(contact);
    if (quota === 0) return 'You cannot have projects.';
    return this.activeCount(owner) >= quota ? `You can have at most ${quota} active project${quota === 1 ? '' : 's'}. Retire one first.` : null;
  }
  /** Counts one creation against the contact's hourly allowance, or says when it may try again. */
  private takeCreationSlot(contact: ContactId): string | null {
    const now = this.now();
    const limit = this.policy.projectCreationsPerHour(contact);
    const recent = (this.creations.get(contact) ?? []).filter(at => at > now - HOUR_MS);
    if (recent.length >= limit) {
      this.creations.set(contact, recent);
      const wait = limit === 0 ? null : Math.max(1, Math.ceil(((recent[0] ?? now) + HOUR_MS - now) / 60_000));
      return wait === null ? 'You cannot create projects.' : `You are creating projects too fast. Try again in ${wait} minute${wait === 1 ? '' : 's'}.`;
    }
    this.creations.set(contact, [...recent, now]);
    return null;
  }

  async create(contact: ContactId, name: string, forContact?: ContactId): Promise<Outcome<ProjectView>> {
    const clean = tidyName(name);
    const problem = projectNameProblem(clean);
    if (problem) return fail(problem);
    const owner = this.ownerKey(forContact ?? contact);
    if (this.state.projects().some(project => project.owner === owner && !project.retired && project.name.toLowerCase() === clean.toLowerCase())) return fail(`There is already a project named "${clean}".`);
    if (forContact === undefined && this.ownerKey(contact) !== null) {
      const refused = this.quotaProblem(contact, owner) ?? this.takeCreationSlot(this.state.canonicalId(contact));
      if (refused) return fail(refused);
    }
    const created = await attempt(() => this.state.createProject(owner, clean));
    if (!created.ok) return created;
    await this.provision(created.value);
    return { ok: true, value: this.view(this.state.projects().find(project => project.id === created.value.id) ?? created.value, contact) };
  }

  /** Creates the project on every configured assistant that supports projects and has no link yet, saving each link as soon as it exists. An assistant that fails is skipped. */
  private async provision(project: ProjectRecord): Promise<void> {
    this.provisioning.add(project.id);
    try {
      for (const provider of this.state.settings().providers) {
        const fresh = this.state.projects().find(item => item.id === project.id);
        if (!fresh || fresh.links[provider] || !this.provisioner.supports(provider)) continue;
        await this.createWorkspace(fresh, provider);
      }
    } finally { this.provisioning.delete(project.id); }
  }
  private async createWorkspace(project: ProjectRecord, provider: ProviderId): Promise<void> {
    let made: Outcome<string>;
    try { made = await this.provisioner.create(provider, project.name); }
    catch { return; }
    if (!made.ok) return;
    try { await this.state.linkProject(project.id, provider, made.value); }
    catch (error) { if (!(error instanceof StateRuleError)) throw error; }
  }

  async use(contact: ContactId, n: number | null): Promise<Outcome<ProjectView | null>> {
    if (n === null) {
      const started = await attempt(() => this.state.useProject(contact, null));
      return started.ok ? { ok: true, value: null } : started;
    }
    const found = this.resolve(contact, n, false);
    if (!found.ok) return found;
    if (found.value.retired) return fail(`Project ${n} is retired. Restore it first.`);
    const started = await attempt(() => this.state.useProject(contact, found.value.id));
    return started.ok ? { ok: true, value: this.view(found.value, contact) } : started;
  }

  private async change(contact: ContactId, n: number, asOwner: boolean, run: (project: ProjectRecord) => Promise<Outcome<ProjectRecord>>): Promise<Outcome<ProjectView>> {
    const found = this.resolve(contact, n, asOwner);
    if (!found.ok) return found;
    const done = await run(found.value);
    return done.ok ? { ok: true, value: this.view(done.value, contact) } : done;
  }

  rename(contact: ContactId, n: number, name: string, asOwner = false): Promise<Outcome<ProjectView>> {
    const clean = tidyName(name);
    const problem = projectNameProblem(clean);
    if (problem) return Promise.resolve(fail(problem));
    return this.change(contact, n, asOwner, project => attempt(() => this.state.renameProject(project.id, clean)));
  }

  retire(contact: ContactId, n: number, asOwner = false): Promise<Outcome<ProjectView>> {
    return this.change(contact, n, asOwner, async project => project.retired ? fail(`Project ${n} is already retired.`) : attempt(() => this.state.retireProject(project.id)));
  }

  restore(contact: ContactId, n: number, asOwner = false): Promise<Outcome<ProjectView>> {
    return this.change(contact, n, asOwner, async project => {
      if (!project.retired) return fail(`Project ${n} is not retired.`);
      const refused = !asOwner && this.ownerKey(contact) !== null ? this.quotaProblem(contact, project.owner) : null;
      return refused ? fail(refused) : attempt(() => this.state.restoreProject(project.id));
    });
  }

  async retry(contact: ContactId, n?: number, asOwner = false): Promise<Outcome<ProjectView>> {
    let found: Outcome<ProjectRecord>;
    if (n !== undefined) found = this.resolve(contact, n, asOwner);
    else {
      const id = this.state.route(contact)?.defaultProjectId;
      const current = id === undefined || id === null ? undefined : this.state.projects().find(project => project.id === id);
      found = current ? { ok: true, value: current } : fail('You have no current project. Say which one to retry.');
    }
    if (!found.ok) return found;
    if (found.value.retired) return fail(`Project ${found.value.n} is retired. Restore it first.`);
    if (this.provisioning.has(found.value.id)) return fail('Its workspaces are being created right now. Try again in a moment.');
    await this.provision(found.value);
    return { ok: true, value: this.view(this.state.projects().find(project => project.id === found.value.id) ?? found.value, contact) };
  }

  async link(n: number, provider: ProviderId, link: string): Promise<Outcome<ProjectView>> {
    const found = this.resolve(null, n, true);
    if (!found.ok) return found;
    const linked = await attempt(() => this.state.linkProject(found.value.id, provider, link.trim()));
    return linked.ok ? { ok: true, value: this.view(linked.value, null) } : linked;
  }

  async assign(n: number, contact: ContactId): Promise<Outcome<ProjectView>> {
    const found = this.resolve(null, n, true);
    if (!found.ok) return found;
    const assigned = await attempt(() => this.state.assignProject(found.value.id, this.ownerKey(contact)));
    return assigned.ok ? { ok: true, value: this.view(assigned.value, contact) } : assigned;
  }

  async unassign(contact: ContactId): Promise<Outcome<null>> {
    await this.state.clearDefaultProject(contact);
    return { ok: true, value: null };
  }
}
