export interface CacheOptions {
  maxEntries: number;
  now?: () => number;
}

interface Entry {
  value: unknown;
  until: number;
}

/**
 * Short-lived result cache with single-flight. It stores what a tool projected BEFORE the user's
 * profile is applied (no grants, no masks), so one entry can serve every profile without leaking:
 * restriction and masking run on each response. Failures are never cached. The key never contains
 * a token or user id: the data is the same for everybody who is allowed to see it.
 */
export class ResultCache {
  private readonly entries = new Map<string, Entry>();
  private readonly loading = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  hits = 0;
  misses = 0;

  constructor(private readonly options: CacheOptions) {
    this.now = options.now ?? Date.now;
  }

  async getOrLoad<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    if (ttlMs <= 0 || this.options.maxEntries <= 0) return load();

    const hit = this.entries.get(key);
    if (hit && hit.until > this.now()) {
      this.hits += 1;
      return hit.value as T;
    }
    const running = this.loading.get(key);
    if (running) {
      this.hits += 1;
      return running as Promise<T>;
    }

    this.misses += 1;
    const promise = load()
      .then((value) => {
        this.store(key, value, ttlMs);
        return value;
      })
      .finally(() => this.loading.delete(key));
    this.loading.set(key, promise);
    return promise;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private store(key: string, value: unknown, ttlMs: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, until: this.now() + ttlMs });
    while (this.entries.size > this.options.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/** Stable key: same tool + same arguments (any key order) -> same entry. */
export function cacheKey(tool: string, input: Record<string, unknown>): string {
  const sorted = Object.keys(input)
    .sort()
    .map((k) => [k, input[k]]);
  return `${tool}:${JSON.stringify(sorted)}`;
}
