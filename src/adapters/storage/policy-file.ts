import { watch, type FSWatcher } from 'node:fs';
import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import {
  DENY_ALL_POLICY, defaultPolicyText, editPolicy, parsePolicy,
  type ContactPolicySummary, type Policy, type PolicyEdit, type RoleSummary,
} from '../../core/policy.js';
import type { Capability, ContactId, Outcome, PolicyPort } from '../../core/ports.js';

const DEBOUNCE_MS = 150;

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function writeAtomically(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp`;
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(text);
    await handle.sync();
  } finally { await handle.close(); }
  await rename(temporary, path);
  await chmod(path, 0o600);
}

/** Reads `path` as text, creating it from the defaults when it does not exist yet. */
async function readOrCreate(path: string): Promise<string> {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if (!isMissing(error)) throw error;
    const text = defaultPolicyText();
    await writeAtomically(path, text);
    return text;
  }
}

/** Reads and validates the policy file, writing the defaults first when it is missing. */
export async function loadPolicy(path: string): Promise<Outcome<Policy>> {
  try { return parsePolicy(await readOrCreate(path)); }
  catch (error) { return { ok: false, reason: `policy.json cannot be read: ${error instanceof Error ? error.message : String(error)}` }; }
}

export interface PolicyStoreOptions {
  path: string;
  /** Called after every read of the file that produced a policy or changed the error. */
  onChange?: (error: string | null) => void;
  debounceMs?: number;
}

/**
 * The policy in force, read from `policy.json`. A valid edit takes effect on its own (file watch, or `reload()`);
 * an invalid one is reported through `error()` and the last good policy stays in force. Before any valid file has
 * been read, contacts may do nothing. It never grants more than the last good file did.
 */
export interface PolicyStore extends PolicyPort {
  /** Reads the file (creating it on first run) and starts watching it. */
  start(): Promise<void>;
  stop(): void;
  reload(): Promise<void>;
  /** Why the file on disk is not in force, or null when it is. */
  error(): string | null;
  roles(): readonly RoleSummary[];
  summary(contact: ContactId): ContactPolicySummary;
  setRole(contact: ContactId, role: string): Promise<Outcome<void>>;
  setCapability(contact: ContactId, capability: Capability, allowed: boolean): Promise<Outcome<void>>;
  setQuota(contact: ContactId, quota: number): Promise<Outcome<void>>;
}

export function createPolicyStore(options: PolicyStoreOptions): PolicyStore {
  const { path, onChange, debounceMs = DEBOUNCE_MS } = options;
  let policy: Policy = DENY_ALL_POLICY;
  let lastError: string | null = null;
  let watcher: FSWatcher | null = null;
  let timer: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };

  function apply(result: Outcome<Policy>): void {
    const error = result.ok ? null : result.reason;
    if (result.ok) policy = result.value;
    if (result.ok || error !== lastError) {
      lastError = error;
      onChange?.(error);
    }
  }

  async function readFileNow(): Promise<Outcome<Policy>> {
    try { return parsePolicy(await readFile(path, 'utf8')); }
    catch (error) {
      return { ok: false, reason: isMissing(error) ? 'policy.json is missing' : `policy.json cannot be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  const reload = (): Promise<void> => serialized(async () => apply(await readFileNow()));

  function schedule(): void {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void reload(); }, debounceMs);
    timer.unref();
  }

  async function mutate(edit: PolicyEdit): Promise<Outcome<void>> {
    return serialized(async () => {
      let text: string;
      try { text = await readOrCreate(path); }
      catch (error) { return { ok: false, reason: `policy.json cannot be read: ${error instanceof Error ? error.message : String(error)}` }; }
      const edited = editPolicy(text, edit);
      if (!edited.ok) return edited;
      try { await writeAtomically(path, edited.value); }
      catch (error) { return { ok: false, reason: `policy.json cannot be written: ${error instanceof Error ? error.message : String(error)}` }; }
      apply(parsePolicy(edited.value));
      return { ok: true, value: undefined };
    });
  }

  return {
    async start() {
      apply(await serialized(() => loadPolicy(path)));
      if (watcher) return;
      // Watch the directory: an atomic replace swaps the file's inode, which a watch on the file would lose.
      const name = basename(path);
      watcher = watch(dirname(path), (_event, changed) => { if (changed === null || changed === name) schedule(); });
      watcher.on('error', () => undefined);
      watcher.unref();
    },
    stop() {
      watcher?.close();
      watcher = null;
      clearTimeout(timer);
      timer = undefined;
    },
    reload,
    error: () => lastError,
    can: (contact, capability, ownerChat) => policy.can(contact, capability, ownerChat),
    projectQuota: contact => policy.projectQuota(contact),
    projectCreationsPerHour: contact => policy.projectCreationsPerHour(contact),
    roles: () => policy.roles(),
    summary: contact => policy.summary(contact),
    setRole: (contact, role) => mutate({ kind: 'role', contact, role }),
    setCapability: (contact, capability, allowed) => mutate({ kind: 'capability', contact, capability, allowed }),
    setQuota: (contact, quota) => mutate({ kind: 'quota', contact, quota }),
  };
}
