import { meterD1 } from "../workers/d1-read-metrics";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformProxy } from "wrangler";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { seedManagedAssemblyBaseline } from "./fixtures/managed-assembly-baseline";
import { metered } from "./fixtures/metered-d1";
import {
  clearPublicCatalogCache,
  createD1PublicCatalogRepository,
} from "../app/modules/catalog/infrastructure/d1-public-catalog-repository";
import { createD1CatalogItemRepository } from "../app/modules/catalog/infrastructure/d1-catalog-item-repository";
import {
  groupCatalogFamilies,
  summarizeCatalogFamilies,
  type PublicCatalogItem,
} from "../app/modules/catalog/domain/public-catalog";

// Storefront pages must not read the whole catalog per request: a category page reads only its product
// types, and repeated reads are served from a per-isolate cache that is revalidated on every request by a
// few-row freshness token (active release version, item generation and fee rates).
const BULK = 200;
const directory = mkdtempSync(join(tmpdir(), "public-catalog-cache-"));
let platform: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>;
let db: D1Database;
let full: PublicCatalogItem[];
const meter = () => metered(db);

beforeAll(async () => {
  const migration = spawnSync("pnpm", ["migrate"], {
    cwd: join(import.meta.dirname, ".."),
    encoding: "utf8",
    env: { ...process.env, D1_PERSIST_TO: directory },
  });
  expect(migration.status, migration.stdout + migration.stderr).toBe(0);
  platform = await getPlatformProxy<{ DB: D1Database }>({
    configPath: join(import.meta.dirname, "..", "wrangler.jsonc"),
    persist: { path: join(directory, "v3") },
    remoteBindings: false,
  });
  db = platform.env.DB;
  await seedManagedAssemblyBaseline(db, BULK);
  full = (await createD1PublicCatalogRepository(db).browse({})).items;
}, 120000);
afterAll(async () => {
  await platform?.dispose();
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(() => clearPublicCatalogCache());

it("reads only the requested category and returns exactly that category", async () => {
  const categories = [...new Set(full.map((item) => item.category))];
  expect(categories.length).toBeGreaterThan(1);
  const all = meter();
  await createD1PublicCatalogRepository(all.binding).browse({});
  for (const category of categories) {
    const { binding, counter } = meter();
    const { items, families } = await createD1PublicCatalogRepository(
      binding,
    ).browse({ category });
    const expected = full.filter((item) => item.category === category);
    expect(items).toEqual(expected);
    for (const item of [expected[0], expected.at(-1)]) {
      if (item)
        expect(
          await createD1PublicCatalogRepository(db).findItem(item.sku),
        ).toEqual(item);
    }
    expect(families).toEqual(groupCatalogFamilies(expected));
    if (category !== "hydraulic-hose")
      expect(counter.reads).toBeLessThan(all.counter.reads / 2);
  }
  const family = groupCatalogFamilies(full).find(
    (candidate) => candidate.category === "hydraulic-hose",
  )!;
  const sku = family.variants.at(-1)!.sku;
  expect(
    await createD1PublicCatalogRepository(db).findFamily({
      category: family.category,
      familyKey: family.familyKey,
      sku,
    }),
  ).toEqual({
    family,
    selected: family.variants.find((variant) => variant.sku === sku),
  });
}, 120000);

it("serves repeated storefront reads from the shared cache after a few-row freshness check", async () => {
  const { binding, counter } = meter();
  const first = await createD1PublicCatalogRepository(binding, {
    sharedCache: true,
  }).browse({});
  expect(first.items).toEqual(full);
  expect(counter.reads).toBeGreaterThan(1000);

  // Each request builds a new repository; the cache outlives it.
  counter.reads = 0;
  const second = await createD1PublicCatalogRepository(binding, {
    sharedCache: true,
  }).browse({});
  expect(second.items).toEqual(full);
  expect(counter.reads).toBeLessThan(50);

  counter.reads = 0;
  const hoses = await createD1PublicCatalogRepository(binding, {
    sharedCache: true,
  }).browse({ category: "hydraulic-hose" });
  expect(hoses.items).toEqual(
    full.filter((item) => item.category === "hydraulic-hose"),
  );
  const sku = hoses.items[3].sku;
  expect(
    await createD1PublicCatalogRepository(binding, {
      sharedCache: true,
    }).findItem(sku),
  ).toEqual(full.find((item) => item.sku === sku));
  expect(counter.reads).toBeLessThan(100);
}, 120000);

it("drops the cached catalog as soon as a product or a fee rate changes", async () => {
  const { binding, counter } = meter();
  const read = () =>
    createD1PublicCatalogRepository(binding, { sharedCache: true }).browse({});
  await read();

  const items = createD1CatalogItemRepository(db);
  const payload = (await items.findPayload("sku", "601R1_B0042"))!;
  if (payload.kind !== "sku" || !payload.price) throw new Error("no price");
  payload.price.amount = 77.25;
  await items.apply({
    payload,
    targetState: "online",
    mode: "edit",
    commandId: "cache-price-edit",
    actorId: "owner-1",
    ipAddress: "local",
    baselineRevisionId: null,
    source: { channel: "manual" },
  });
  counter.reads = 0;
  const afterEdit = await read();
  expect(counter.reads).toBeGreaterThan(1000);
  expect(
    afterEdit.items.find((item) => item.sku === "601R1_B0042")?.offer
      ?.referencePrice,
  ).toBe(77.25);

  await db
    .prepare(
      "UPDATE cutting_labeling_fee_rates SET rate_per_piece = rate_per_piece + 1.5, version = version + 1 WHERE scope_key = 'global'",
    )
    .run();
  counter.reads = 0;
  const afterFee = await read();
  expect(counter.reads).toBeGreaterThan(1000);
  expect(JSON.stringify(afterFee.items)).not.toBe(
    JSON.stringify(afterEdit.items),
  );
}, 120000);

it("keeps request-scoped reads (quoting) off the shared cache", async () => {
  const warm = meter();
  await createD1PublicCatalogRepository(warm.binding, {
    sharedCache: true,
  }).browse({});
  // Earlier tests changed prices and fees, so compare with a fresh uncached read.
  const expected = (await createD1PublicCatalogRepository(db).browse({}))
    .items[0];
  const { binding, counter } = meter();
  expect(
    await createD1PublicCatalogRepository(binding).findItem(expected.sku),
  ).toEqual(expected);
  expect(counter.reads).toBeGreaterThan(50);
}, 120000);

it("serves compact summaries across isolate resets and invalidates edge data on fee changes", async () => {
  const storage = new Map<string, Response>();
  const writes: Promise<unknown>[] = [];
  const edgeCache = {
    origin: "https://customhoseco.com",
    cache: {
      match: async (request: RequestInfo | URL) =>
        storage.get((request as Request).url)?.clone(),
      put: async (request: RequestInfo | URL, response: Response) => {
        storage.set((request as Request).url, response.clone());
      },
    },
    waitUntil: (promise: Promise<unknown>) => {
      writes.push(promise);
    },
  };
  const firstMeter = meterD1(db);
  const first = await createD1PublicCatalogRepository(firstMeter.binding, {
    sharedCache: true,
    edgeCache,
  }).browseSummaries({});
  expect(first).toEqual(
    summarizeCatalogFamilies(
      groupCatalogFamilies(
        (await createD1PublicCatalogRepository(db).browse({})).items,
      ),
    ),
  );
  expect(first[0]).not.toHaveProperty("variants");
  await Promise.all(writes);
  clearPublicCatalogCache(); // Another isolate, with a fresh per-request metering wrapper.
  const next = meterD1(db);
  expect(
    await createD1PublicCatalogRepository(next.binding, {
      sharedCache: true,
      edgeCache,
    }).browseSummaries({}),
  ).toEqual(first);
  expect(next.metrics.rowsRead).toBeLessThan(50);
  expect(next.metrics.catalogCache.edge).toBe(1);
  const memory = meterD1(db);
  expect(
    await createD1PublicCatalogRepository(memory.binding, {
      sharedCache: true,
      edgeCache,
    }).browseSummaries({}),
  ).toEqual(first);
  expect(memory.metrics.rowsRead).toBeLessThan(50);
  expect(memory.metrics.catalogCache.memory).toBe(1);
  await db
    .prepare(
      "UPDATE cutting_labeling_fee_rates SET version=version+1, rate_per_piece=rate_per_piece+0.01 WHERE scope_key='global'",
    )
    .run();
  clearPublicCatalogCache();
  const changed = meterD1(db);
  const refreshed = await createD1PublicCatalogRepository(changed.binding, {
    sharedCache: true,
    edgeCache,
  }).browseSummaries({});
  expect(changed.metrics.rowsRead).toBeGreaterThan(1000);
  expect(refreshed).not.toEqual(first);
  await Promise.all(writes);
  // Arbitrary search still matches variants and has the same count/minimum-price semantics.
  const query = full[0].sku;
  const search = await createD1PublicCatalogRepository(db, {
    sharedCache: true,
    edgeCache,
  }).browseSummaries({ query });
  expect(search).toEqual(
    summarizeCatalogFamilies(
      (await createD1PublicCatalogRepository(db).browse({ query })).families,
    ),
  );
});

it("caches direct SKU reads but quoting bypasses both public caches", async () => {
  const sku = full[0].sku;
  const first = meterD1(db);
  const expected = await createD1PublicCatalogRepository(first.binding, {
    sharedCache: true,
  }).findItem(sku);
  const next = meterD1(db);
  expect(
    await createD1PublicCatalogRepository(next.binding, {
      sharedCache: true,
    }).findItem(sku),
  ).toEqual(expected);
  expect(next.metrics.rowsRead).toBeLessThan(50);
  const quote = meterD1(db);
  expect(
    await createD1PublicCatalogRepository(quote.binding, {
      cacheItems: true,
    }).findItem(sku),
  ).toEqual(expected);
  expect(quote.metrics.rowsRead).toBeGreaterThan(50);
});

it("does not persist data read across a publication change, and survives an edge-cache outage", async () => {
  const storage = new Map<string, Response>();
  const writes: Promise<unknown>[] = [];
  let changed = false;
  const racing = new Proxy(db, {
    get(target, key) {
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const result = await target.batch(statements);
          if (!changed) {
            changed = true;
            await db
              .prepare(
                "UPDATE cutting_labeling_fee_rates SET version=version+1 WHERE scope_key='global'",
              )
              .run();
          }
          return result;
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const edgeCache = {
    origin: "https://customhoseco.com",
    cache: {
      match: async (request: RequestInfo | URL) =>
        storage.get((request as Request).url)?.clone(),
      put: async (request: RequestInfo | URL, response: Response) => {
        storage.set((request as Request).url, response.clone());
      },
    },
    waitUntil: (promise: Promise<unknown>) => {
      writes.push(promise);
    },
  };
  const before = await createD1PublicCatalogRepository(racing, {
    sharedCache: true,
    edgeCache,
  }).browseSummaries({});
  await Promise.all(writes);
  expect(storage.size).toBe(0);
  const after = await createD1PublicCatalogRepository(racing, {
    sharedCache: true,
    edgeCache,
  }).browseSummaries({});
  expect(after).not.toEqual(before);
  await Promise.all(writes);
  clearPublicCatalogCache();
  const unavailable = {
    ...edgeCache,
    cache: {
      match: async () => {
        throw new Error("cache unavailable");
      },
      put: async () => {
        throw new Error("cache unavailable");
      },
    },
  };
  expect(
    await createD1PublicCatalogRepository(db, {
      sharedCache: true,
      edgeCache: unavailable,
    }).browseSummaries({}),
  ).toEqual(after);
  await Promise.all(writes);
});

it("caches the hoses Build a Hose may offer as one small entry", async () => {
  const storage = new Map<string, Response>();
  const writes: Promise<unknown>[] = [];
  const edgeCache = {
    origin: "https://customhoseco.com",
    cache: {
      match: async (request: RequestInfo | URL) =>
        storage.get((request as Request).url)?.clone(),
      put: async (request: RequestInfo | URL, response: Response) => {
        storage.set((request as Request).url, response.clone());
      },
    },
    waitUntil: (promise: Promise<unknown>) => {
      writes.push(promise);
    },
  };
  const expected = await createD1PublicCatalogRepository(db).assemblyHoseSkus();
  // No assemblies are generated in this baseline, so the list may be empty; which hoses it holds
  // is checked against End A in one-piece-assemblies-d1.integration.test.ts.
  expect(new Set(expected).size).toBe(expected.length);
  expect(
    await createD1PublicCatalogRepository(db, {
      sharedCache: true,
      edgeCache,
    }).assemblyHoseSkus(),
  ).toEqual(expected);
  await Promise.all(writes);
  const entry = [...storage].find(([url]) =>
    url.includes("assembly-hose-skus"),
  );
  expect(JSON.parse(await entry![1].clone().text())).toEqual(expected);
  clearPublicCatalogCache(); // Another isolate reads the cached list, not the compatibility view.
  const next = meterD1(db);
  expect(
    await createD1PublicCatalogRepository(next.binding, {
      sharedCache: true,
      edgeCache,
    }).assemblyHoseSkus(),
  ).toEqual(expected);
  expect(next.metrics.rowsRead).toBeLessThan(50);
  expect(next.metrics.catalogCache.edge).toBe(1);
});

// Crawlers rotate through many data centers; the Cache API is per colo, so each new colo
// used to re-read the catalog from D1. The KV tier is shared by every colo.
it("serves a cold data center from the shared KV tier without reading the catalog", async () => {
  const kv = new Map<string, string>();
  const kvWrites: string[] = [];
  const writes: Promise<unknown>[] = [];
  const store = {
    get: async (key: string) => kv.get(key) ?? null,
    put: async (key: string, value: string) => {
      kvWrites.push(key);
      kv.set(key, value);
    },
  };
  const colo = () => {
    const storage = new Map<string, Response>();
    return {
      storage,
      edgeCache: {
        origin: "https://customhoseco.com",
        store,
        cache: {
          match: async (request: RequestInfo | URL) =>
            storage.get((request as Request).url)?.clone(),
          put: async (request: RequestInfo | URL, response: Response) => {
            storage.set((request as Request).url, response.clone());
          },
        },
        waitUntil: (promise: Promise<unknown>) => {
          writes.push(promise);
        },
      },
    };
  };
  const category = full[0].category;

  const first = colo();
  const firstMeter = meterD1(db);
  const firstRepository = createD1PublicCatalogRepository(firstMeter.binding, {
    sharedCache: true,
    edgeCache: first.edgeCache,
  });
  const summaries = await firstRepository.browseSummaries({ category });
  const items = await firstRepository.browse({ category });
  await firstRepository.findItem(full[0].sku);
  await Promise.all(writes);
  expect(firstMeter.metrics.catalogCache.miss).toBeGreaterThan(0);
  expect(firstMeter.metrics.rowsRead).toBeGreaterThan(100);
  // Single-SKU reads are cheap in D1 and stay out of KV to save its write allowance.
  expect(kvWrites.some((key) => key.includes("sku%3A"))).toBe(false);
  expect(kvWrites.length).toBeGreaterThan(0);

  clearPublicCatalogCache(); // A fresh isolate in another colo with an empty Cache API.
  const second = colo();
  const secondMeter = meterD1(db);
  const secondRepository = createD1PublicCatalogRepository(
    secondMeter.binding,
    {
      sharedCache: true,
      edgeCache: second.edgeCache,
    },
  );
  expect(await secondRepository.browseSummaries({ category })).toEqual(
    summaries,
  );
  expect(await secondRepository.browse({ category })).toEqual(items);
  expect(secondMeter.metrics.rowsRead).toBeLessThan(50);
  expect(secondMeter.metrics.catalogCache.miss).toBe(0);
  expect(secondMeter.metrics.catalogCache.global).toBeGreaterThan(0);
  await Promise.all(writes);
  // The colo is backfilled from KV, so its next isolate skips KV as well.
  expect(second.storage.size).toBeGreaterThan(0);

  // A catalog change moves the token: KV entries for the old token are never served.
  await db
    .prepare(
      "UPDATE cutting_labeling_fee_rates SET version=version+1, rate_per_piece=rate_per_piece+0.01 WHERE scope_key='global'",
    )
    .run();
  clearPublicCatalogCache();
  const changed = meterD1(db);
  const refreshed = await createD1PublicCatalogRepository(changed.binding, {
    sharedCache: true,
    edgeCache: colo().edgeCache,
  }).browseSummaries({ category });
  expect(changed.metrics.catalogCache.global).toBe(0);
  expect(changed.metrics.rowsRead).toBeGreaterThan(100);
  expect(refreshed).toEqual(
    await createD1PublicCatalogRepository(db).browseSummaries({ category }),
  );
  await Promise.all(writes);

  // An unavailable or exhausted KV quota degrades to D1 instead of failing the page.
  clearPublicCatalogCache();
  const broken = colo().edgeCache;
  broken.store = {
    get: async () => {
      throw new Error("KV get() limit exceeded for the day.");
    },
    put: async () => {
      throw new Error("KV put() limit exceeded for the day.");
    },
  };
  expect(
    await createD1PublicCatalogRepository(db, {
      sharedCache: true,
      edgeCache: broken,
    }).browseSummaries({ category }),
  ).toEqual(refreshed);
  await Promise.all(writes);
}, 120000);
