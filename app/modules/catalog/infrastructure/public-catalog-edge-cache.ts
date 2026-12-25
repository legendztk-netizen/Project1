// Only public catalog DTOs belong here. Identity/session/quote responses must never
// enter this cache. Every lookup is preceded by a fresh D1 publication token.

// Global tier (Workers KV). The Cache API is per data center, so crawlers rotating
// through many colos missed it on almost every request and each miss re-read tens of
// thousands of D1 rows. KV is shared by every colo. Keys carry the freshness token,
// so a stale entry can never be served for a newer catalog; old ones simply expire.
export interface PublicCatalogStore {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options: { expirationTtl: number },
  ): Promise<unknown>;
}

export interface PublicCatalogEdgeCache {
  cache: Pick<Cache, "match" | "put">;
  store?: PublicCatalogStore;
  origin: string;
  waitUntil: (promise: Promise<unknown>) => void;
}

// Entries are immutable per token, so lifetimes only bound storage, not freshness.
export const CATALOG_EDGE_CACHE_SECONDS = 86_400;
export const CATALOG_STORE_TTL_SECONDS = 7 * 86_400;

export async function catalogCacheKey(
  origin: string,
  token: string,
  scope: string,
) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  const version = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  // Bump the namespace whenever the serialized DTO or its interpretation changes.
  return new Request(
    new URL(
      `/__public-catalog-cache/v7/${version}/${encodeURIComponent(scope)}`,
      origin,
    ),
  );
}

// The KV key mirrors the Cache API key path, so both tiers share one namespace version.
export function catalogStoreKey(cacheKey: Request) {
  return new URL(cacheKey.url).pathname.slice(1);
}

export function storefrontCatalogCache(context: {
  env: { PUBLIC_STOREFRONT_ORIGIN: string; CATALOG_CACHE?: KVNamespace };
  ctx: { waitUntil: (promise: Promise<unknown>) => void };
}): PublicCatalogEdgeCache | undefined {
  if (typeof caches === "undefined" || !("default" in caches)) return undefined;
  const kv = context.env.CATALOG_CACHE;
  return {
    cache: (caches as CacheStorage & { default: Cache }).default,
    store: kv
      ? {
          get: (key) => kv.get(key),
          put: (key, value, options) => kv.put(key, value, options),
        }
      : undefined,
    origin: context.env.PUBLIC_STOREFRONT_ORIGIN,
    waitUntil: (promise) => context.ctx.waitUntil(promise),
  };
}
