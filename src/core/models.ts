import type { ContactId, ModelChoice, ModelPort, ModelView, Outcome } from './ports.js';
import { providerName } from './providers.js';
import type { RoutingState } from './state.js';

export interface ModelsDeps {
  store: RoutingState;
  onChange?: () => void;
}

/** Per-contact assistant selection over {@link RoutingState} and global assistant pause times. */
export function createModels({ store, onChange }: ModelsDeps): ModelPort {
  function list(contact: ContactId): ModelView[] {
    const enabled = store.settings().providers;
    const current = store.providerOf(contact);
    return enabled.map((id, index) => ({
      n: index + 1,
      id,
      name: providerName(id),
      current: id === current,
      limitedUntil: store.limitedUntil(id),
    }));
  }

  return {
    list,
    async choose(contact, query): Promise<Outcome<ModelChoice>> {
      const trimmed = query.trim();
      const models = list(contact);
      let target: ModelView | undefined;
      if (/^\d{1,9}$/.test(trimmed)) {
        target = models.find(item => item.n === Number(trimmed));
      } else {
        const wanted = trimmed.toLowerCase();
        target = models.find(item => item.id.toLowerCase() === wanted || item.name.toLowerCase() === wanted);
      }
      if (!target) return { ok: false, reason: 'Unknown or disabled assistant.' };
      if (target.current) return { ok: true, value: { model: target, changed: false } };
      await store.setProvider(contact, target.id);
      onChange?.();
      return { ok: true, value: { model: { ...target, current: true }, changed: true } };
    },
  };
}
