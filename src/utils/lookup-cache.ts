/**
 * Small in-memory caches for lookups that rarely change and are read again and again:
 * a flexible asset type's fields (read on every flexible asset create and update), the
 * organization listing the name fallback walks, and the unfiltered flexible asset type list.
 *
 * Rules every cache here follows:
 * - Keys never hold a credential: {@link credentialScope} is a sha256 of the API endpoint and
 *   the credential, so two keys (or two tenants) never share an entry.
 * - Concurrent loads of the same key share one in-flight request.
 * - A load that fails, or a result the caller marks as not cacheable (a partial read), is not
 *   stored; the next call loads again.
 * - Expired entries are swept on insert (at most once a minute), and the cache is capped,
 *   dropping the oldest entries first.
 * - {@link TtlCache.delete} also discards a load still in flight for that key, so a result read
 *   before the invalidation is never stored after it.
 */
import { createHash } from "node:crypto";

export interface TtlCacheOptions {
  ttlMs: number;
  maxEntries: number;
  /** Least time between two sweeps of expired entries (default one minute). */
  sweepIntervalMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}

/** A value and whether it came from the cache (false: loaded by this call or one it joined). */
export interface CacheRead<T> {
  value: T;
  cached: boolean;
}

export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private lastSweep: number;

  constructor(options: TtlCacheOptions) {
    this.ttlMs = options.ttlMs;
    this.maxEntries = Math.max(1, options.maxEntries);
    this.sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    this.lastSweep = this.now();
  }

  /** Number of stored entries (expired ones not yet swept included). */
  get size(): number {
    return this.entries.size;
  }

  /** The stored value for a key, or undefined when absent or expired. */
  peek(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  /**
   * The value for `key`: from the cache while fresh, otherwise from `load`. Concurrent calls for
   * the same key share one load. The loaded value is stored only when `cacheable(value)` is true.
   */
  async get(
    key: string,
    load: () => Promise<T>,
    cacheable: (value: T) => boolean = () => true
  ): Promise<CacheRead<T>> {
    const hit = this.peek(key);
    if (hit !== undefined) return { value: hit, cached: true };

    const pending = this.inflight.get(key);
    if (pending) return { value: await pending, cached: false };

    const promise: Promise<T> = Promise.resolve()
      .then(load)
      .then((value) => {
        // Store only if this load is still the current one (no delete() or clear() since).
        if (this.inflight.get(key) === promise && cacheable(value)) this.set(key, value);
        return value;
      });
    this.inflight.set(key, promise);
    try {
      return { value: await promise, cached: false };
    } finally {
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    }
  }

  /** Drop a key, and any load in flight for it, so the next read loads afresh. */
  delete(key: string): void {
    this.entries.delete(key);
    this.inflight.delete(key);
  }

  /** Drop every key starting with `prefix`. */
  deletePrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.entries.delete(key);
    for (const key of [...this.inflight.keys()]) if (key.startsWith(prefix)) this.inflight.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.lastSweep = this.now();
  }

  private set(key: string, value: T): void {
    const now = this.now();
    if (now - this.lastSweep >= this.sweepIntervalMs) {
      this.lastSweep = now;
      for (const [k, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(k);
    }
    // Re-inserting moves the key to the end, so insertion order stays oldest-first.
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: now + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }
}

/**
 * A cache key prefix for one credential on one IT Glue endpoint: a sha256, never the credential
 * itself. The credential is the one requests are sent with (a JWT wins over an API key).
 */
export function credentialScope(baseUrl: string, credential: string): string {
  return createHash("sha256").update(`${baseUrl}\n${credential}`).digest("hex");
}

export const FLEXIBLE_ASSET_FIELDS_TTL_MS = 60 * 60 * 1000;
export const ORGANIZATION_LIST_TTL_MS = 10 * 60 * 1000;
export const FLEXIBLE_ASSET_TYPES_TTL_MS = 60 * 60 * 1000;

/** Every cache in this module, so tests can start from empty. */
const registry: Array<TtlCache<unknown>> = [];

export function registerCache<T>(cache: TtlCache<T>): TtlCache<T> {
  registry.push(cache as TtlCache<unknown>);
  return cache;
}

/** Empty every registered lookup cache (tests). */
export function resetLookupCaches(): void {
  for (const cache of registry) cache.clear();
}
