export interface CacheEntry<T> {
  version: number;
  value: T;
  expiresAt: number;
  hits: number;
}

export class MemoryCache {
  private readonly store = new Map<string, CacheEntry<unknown>>();

  constructor(private readonly maxEntries = 250) {}

  get<T>(key: string, version: number): T | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.version !== version || Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    entry.hits++;
    // Refresh insertion order for lightweight LRU eviction.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value as T;
  }

  set<T>(key: string, version: number, value: T, ttlMs = 30_000): T {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    this.store.set(key, {
      version,
      value,
      expiresAt: Date.now() + ttlMs,
      hits: 0,
    });
    return value;
  }

  invalidateAll() {
    this.store.clear();
  }

  stats() {
    let totalHits = 0;
    const now = Date.now();
    let activeEntries = 0;
    for (const [key, entry] of this.store) {
      if (now > entry.expiresAt) {
        this.store.delete(key);
      } else {
        activeEntries++;
        totalHits += entry.hits;
      }
    }
    return {
      entries: activeEntries,
      maxEntries: this.maxEntries,
      totalHits,
    };
  }
}
