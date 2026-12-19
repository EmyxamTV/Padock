// Coalesce concurrent reads and reuse a short-lived sample across viewers.
// Failed reads are never cached; invalidation also discards in-flight results.
export class SampleCache<T> {
  private readonly entries = new Map<string, { promise: Promise<T>; expiresAt: number }>();

  constructor(private readonly ttlMs: number, private readonly maxEntries = 2000) {}

  get(key: string, read: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    if (this.entries.size >= this.maxEntries) {
      for (const [id, entry] of this.entries) if (entry.expiresAt <= Date.now()) this.entries.delete(id);
      if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    }
    const entry = { promise: Promise.resolve().then(read), expiresAt: Infinity };
    this.entries.set(key, entry);
    entry.promise = entry.promise.then((value) => {
      entry.expiresAt = Date.now() + this.ttlMs;
      return value;
    }, (error) => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    });
    return entry.promise;
  }

  delete(key: string) { this.entries.delete(key); }
}
