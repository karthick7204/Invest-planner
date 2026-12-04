import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createNseStockCacheService,
  isIndianMarketOpen,
  type StockQuote,
} from "../service/nseStockCacheService.js";
import type { RedisCacheStore } from "../config/redisClient.js";

function createFakeRedisStore(options: { failAll?: boolean } = {}) {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let nowMs = Date.UTC(2026, 11, 4, 5, 0, 0); // Friday 10:30 IST (market open)

  const setNow = (ms: number) => {
    nowMs = ms;
  };

  const redisStore: RedisCacheStore = {
    async get(key: string) {
      if (options.failAll) return null;
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= nowMs) {
        store.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key: string, value: string, ttlSeconds: number) {
      if (options.failAll) return false;
      store.set(key, { value, expiresAt: nowMs + ttlSeconds * 1000 });
      return true;
    },
    async del(key: string) {
      if (options.failAll) return false;
      return store.delete(key);
    },
    isReady() {
      return !options.failAll;
    },
    getStatus() {
      return {
        configured: !options.failAll,
        connected: !options.failAll,
        status: options.failAll ? "unconfigured" : "ready",
      };
    },
  };

  return { redisStore, store, getNow: () => nowMs, setNow };
}

const SAMPLE_STOCKS: StockQuote[] = [
  { symbol: "RELIANCE", lastprice: 2950.5 },
  { symbol: "TCS", lastprice: 4120.0 },
  { symbol: "INFY", lastprice: 1845.25 },
];

describe("isIndianMarketOpen", () => {
  it("returns true on weekday during NSE trading hours (10:30 IST)", () => {
    // 2026-12-04 is Friday; 05:00 UTC = 10:30 IST
    const fri1030Ist = Date.UTC(2026, 11, 4, 5, 0, 0);
    assert.equal(isIndianMarketOpen(fri1030Ist), true);
  });

  it("returns false after market close (16:00 IST)", () => {
    // 10:30 UTC = 16:00 IST
    const fri1600Ist = Date.UTC(2026, 11, 4, 10, 30, 0);
    assert.equal(isIndianMarketOpen(fri1600Ist), false);
  });

  it("returns false on Saturday even during daytime IST", () => {
    // 2026-12-05 is Saturday; 05:30 UTC = 11:00 IST
    const sat1100Ist = Date.UTC(2026, 11, 5, 5, 30, 0);
    assert.equal(isIndianMarketOpen(sat1100Ist), false);
  });
});

describe("NSE Stock Redis Cache Service", () => {
  it("populates Redis on cache miss and serves subsequent reads from Redis without hitting NSE", async () => {
    const { redisStore, getNow } = createFakeRedisStore();
    let nseCalls = 0;

    const service = createNseStockCacheService({
      redisStore,
      nowFn: getNow,
      marketTtlSeconds: 180,
      offMarketTtlSeconds: 1800,
      fetchFromNse: async () => {
        nseCalls++;
        return SAMPLE_STOCKS;
      },
    });

    const first = await service.getIndexStocks("NIFTY 100");
    assert.equal(nseCalls, 1);
    assert.equal(first.cached, false);
    assert.equal(first.source, "nse-live");
    assert.equal(first.ttlSeconds, 180);
    assert.equal(first.stocks.length, 3);

    // Clear L1 memory to ensure Redis is truly serving the hit
    service.clearMemoryCache();

    const second = await service.getIndexStocks("NIFTY 100");
    assert.equal(nseCalls, 1, "Second request must be served from Redis, not NSE");
    assert.equal(second.cached, true);
    assert.equal(second.source, "redis");
    assert.equal(second.stale, false);
    assert.deepEqual(second.stocks, SAMPLE_STOCKS);
  });

  it("coalesces concurrent cache-miss requests into a single live NSE call (thundering herd protection)", async () => {
    const { redisStore, getNow } = createFakeRedisStore();
    let nseCalls = 0;

    const service = createNseStockCacheService({
      redisStore,
      nowFn: getNow,
      fetchFromNse: async () => {
        nseCalls++;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return SAMPLE_STOCKS;
      },
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () => service.getIndexStocks("NIFTY 100"))
    );

    assert.equal(nseCalls, 1, "10 concurrent callers should trigger exactly 1 NSE fetch");
    for (const res of results) {
      assert.equal(res.stocks.length, 3);
    }
  });

  it("serves stale fallback snapshot instead of crashing when NSE fails after primary TTL expires", async () => {
    const { redisStore, getNow, setNow } = createFakeRedisStore();
    let shouldFail = false;

    const service = createNseStockCacheService({
      redisStore,
      nowFn: getNow,
      marketTtlSeconds: 60,
      staleTtlSeconds: 3600,
      fetchFromNse: async () => {
        if (shouldFail) {
          throw new Error("NSE 403 Forbidden / Rate Limited");
        }
        return SAMPLE_STOCKS;
      },
    });

    // Warm cache
    const initial = await service.getIndexStocks("NIFTY 100");
    assert.equal(initial.source, "nse-live");

    // Advance time past primary TTL (60s) and simulate NSE outage
    setNow(getNow() + 120_000);
    shouldFail = true;

    const fallback = await service.getIndexStocks("NIFTY 100");
    assert.equal(fallback.cached, true);
    assert.equal(fallback.stale, true);
    assert.equal(fallback.source, "stale-fallback");
    assert.deepEqual(fallback.stocks, SAMPLE_STOCKS);
  });

  it("falls back seamlessly to in-memory cache when Redis is unconfigured or unavailable", async () => {
    const { redisStore, getNow } = createFakeRedisStore({ failAll: true });
    let nseCalls = 0;

    const service = createNseStockCacheService({
      redisStore,
      nowFn: getNow,
      fetchFromNse: async () => {
        nseCalls++;
        return SAMPLE_STOCKS;
      },
    });

    const first = await service.getIndexStocks("NIFTY 100");
    assert.equal(nseCalls, 1);
    assert.equal(first.source, "nse-live");

    const second = await service.getIndexStocks("NIFTY 100");
    assert.equal(nseCalls, 1);
    assert.equal(second.cached, true);
    assert.equal(second.source, "memory");
  });

  it("enforces refresh cooldown on forceRefresh to prevent cache-bypass spam", async () => {
    const { redisStore, getNow, setNow } = createFakeRedisStore();
    let nseCalls = 0;

    const service = createNseStockCacheService({
      redisStore,
      nowFn: getNow,
      minRefreshCooldownSeconds: 30,
      fetchFromNse: async () => {
        nseCalls++;
        return SAMPLE_STOCKS;
      },
    });

    await service.getIndexStocks("NIFTY 100");
    assert.equal(nseCalls, 1);

    // 10s later -> forceRefresh should be ignored (cooldown active)
    setNow(getNow() + 10_000);
    const blocked = await service.getIndexStocks("NIFTY 100", { forceRefresh: true });
    assert.equal(nseCalls, 1);
    assert.equal(blocked.cached, true);

    // 35s later -> forceRefresh should be allowed
    setNow(getNow() + 35_000);
    const refreshed = await service.getIndexStocks("NIFTY 100", { forceRefresh: true });
    assert.equal(nseCalls, 2);
    assert.equal(refreshed.source, "nse-live");
  });

  it("uses off-market TTL outside NSE trading hours", async () => {
    const { redisStore, getNow, setNow } = createFakeRedisStore();
    // Saturday 11:00 IST
    setNow(Date.UTC(2026, 11, 5, 5, 30, 0));

    const service = createNseStockCacheService({
      redisStore,
      nowFn: getNow,
      marketTtlSeconds: 180,
      offMarketTtlSeconds: 1800,
      fetchFromNse: async () => SAMPLE_STOCKS,
    });

    const result = await service.getIndexStocks("NIFTY 100");
    assert.equal(result.marketOpen, false);
    assert.equal(result.ttlSeconds, 1800);
  });
});
