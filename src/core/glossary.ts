export interface GlossaryProfile {
  id: string;
  name: string;
  terms: string;
  updatedAt: number;
}

export interface GlossaryStore {
  activeId: string;
  profiles: GlossaryProfile[];
}

export const MAX_GLOSSARY_PROFILES = 24;
export const MAX_GLOSSARY_TERMS_CHARS = 2000;

export const DEFAULT_GLOSSARIES: GlossaryStore = {
  activeId: 'default',
  profiles: [{ id: 'default', name: '默认术语', terms: '', updatedAt: 0 }]
};

export function normalizeGlossaries(raw: unknown, fallbackTerms = ''): GlossaryStore {
  if (!raw || typeof raw !== 'object') {
    return {
      activeId: 'default',
      profiles: [{ id: 'default', name: '默认术语', terms: fallbackTerms.slice(0, MAX_GLOSSARY_TERMS_CHARS), updatedAt: 0 }]
    };
  }
  const input = raw as Partial<GlossaryStore>;
  const seen = new Set<string>();
  const profiles: GlossaryProfile[] = [];
  for (const item of Array.isArray(input.profiles) ? input.profiles : []) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : '';
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : '';
    const terms = typeof item.terms === 'string' ? item.terms.slice(0, MAX_GLOSSARY_TERMS_CHARS) : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    profiles.push({
      id,
      name,
      terms,
      updatedAt: Number.isFinite(item.updatedAt) ? Number(item.updatedAt) : 0
    });
    if (profiles.length >= MAX_GLOSSARY_PROFILES) break;
  }
  if (!profiles.length) {
    profiles.push({ id: 'default', name: '默认术语', terms: fallbackTerms.slice(0, MAX_GLOSSARY_TERMS_CHARS), updatedAt: 0 });
  }
  const activeId = typeof input.activeId === 'string' && profiles.some(p => p.id === input.activeId)
    ? input.activeId
    : profiles[0].id;
  return { activeId, profiles };
}

export function activeGlossary(store: GlossaryStore): GlossaryProfile {
  return store.profiles.find(p => p.id === store.activeId) ?? store.profiles[0];
}

export function upsertGlossary(
  store: GlossaryStore,
  entry: { id?: string; name: string; terms: string },
  now = Date.now()
): GlossaryStore {
  const name = entry.name.trim().slice(0, 60);
  if (!name) throw new Error('请填写术语包名称。');
  const terms = entry.terms.slice(0, MAX_GLOSSARY_TERMS_CHARS);
  const next = structuredClone(store);
  const existing = entry.id ? next.profiles.find(p => p.id === entry.id) : undefined;
  if (existing) {
    existing.name = name;
    existing.terms = terms;
    existing.updatedAt = now;
    next.activeId = existing.id;
    return next;
  }
  if (next.profiles.length >= MAX_GLOSSARY_PROFILES) {
    throw new Error(`最多保存 ${MAX_GLOSSARY_PROFILES} 套术语包。`);
  }
  const id = entry.id?.trim().slice(0, 64) || `g-${crypto.randomUUID().slice(0, 8)}`;
  next.profiles.push({ id, name, terms, updatedAt: now });
  next.activeId = id;
  return next;
}

export function deleteGlossary(store: GlossaryStore, id: string): GlossaryStore {
  if (store.profiles.length <= 1) throw new Error('至少保留一套术语包。');
  const profiles = store.profiles.filter(p => p.id !== id);
  if (!profiles.length) throw new Error('至少保留一套术语包。');
  const activeId = profiles.some(p => p.id === store.activeId) ? store.activeId : profiles[0].id;
  return { activeId, profiles };
}
