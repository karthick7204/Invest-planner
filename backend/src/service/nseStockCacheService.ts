import { NseIndia } from "stock-nse-india-secure";
import { defaultRedisStore, type RedisCacheStore } from "../config/redisClient.js";

export interface StockQuote {
  symbol: string;
  lastprice: number;
}

export type StockCacheSource = "redis" | "memory" | "nse-live" | "stale-fallback";

export interface CachedStockPayload {
  stocks: StockQuote[];
  fetchedAt: string;
}

export interface CachedStockResult {
  stocks: StockQuote[];
  source: StockCacheSource;
  cached: boolean;
  stale: boolean;
  fetchedAt: string;
  ttlSeconds: number;
  marketOpen: boolean;
}

interface MemoryCacheEntry {
  payload: CachedStockPayload;
  expiresAt: number;
}

export interface NseStockCacheDependencies {
  redisStore?: RedisCacheStore;
  fetchFromNse?: (indexName: string) => Promise<StockQuote[]>;
  nowFn?: () => number;
  marketTtlSeconds?: number;
  offMarketTtlSeconds?: number;
  staleTtlSeconds?: number;
  minRefreshCooldownSeconds?: number;
}

const DEFAULT_INDEX = "NIFTY 100";
const CACHE_KEY_PREFIX = "nse:index:";
const STALE_SUFFIX = ":stale";

const IST_OFFSET_MINUTES = 330; // UTC+5:30

/**
 * Determine if Indian NSE equity markets are currently open
 * (Monday-Friday, 09:15 - 15:30 IST).
 */
export function isIndianMarketOpen(timestampMs: number = Date.now()): boolean {
  const istDate = new Date(timestampMs + IST_OFFSET_MINUTES * 60_000);
  const day = istDate.getUTCDay(); // 0 = Sun, 6 = Sat
  if (day === 0 || day === 6) {
    return false;
  }

  const minutesSinceMidnight = istDate.getUTCHours() * 60 + istDate.getUTCMinutes();
  const marketOpenMinutes = 9 * 60 + 15; // 09:15 IST
  const marketCloseMinutes = 15 * 60 + 30; // 15:30 IST
  return minutesSinceMidnight >= marketOpenMinutes && minutesSinceMidnight <= marketCloseMinutes;
}

function parsePositiveInt(envVal: string | undefined, fallback: number): number {
  if (!envVal) return fallback;
  const parsed = Number.parseInt(envVal, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeNsePayload(raw: unknown): StockQuote[] {
  const data = (raw as { data?: unknown[] } | null)?.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Failed to fetch stocks from NSE - empty response");
  }

  const normalized: StockQuote[] = [];
  for (const item of data) {
    const rec = item as { symbol?: unknown; lastPrice?: unknown; lastprice?: unknown };
    if (typeof rec.symbol !== "string" || !rec.symbol.trim()) continue;

    const rawPrice = rec.lastPrice ?? rec.lastprice;
    const price =
      typeof rawPrice === "string"
        ? Number(rawPrice.replace(/,/g, ""))
        : Number(rawPrice);

    if (!Number.isFinite(price) || price <= 0) continue;

    normalized.push({
      symbol: rec.symbol.trim(),
      lastprice: price,
    });
  }

  if (normalized.length === 0) {
    throw new Error("Failed to parse valid stock prices from NSE response");
  }

  return normalized;
}

function safeParseCachedPayload(raw: string | null): CachedStockPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedStockPayload>;
    if (!Array.isArray(parsed.stocks) || parsed.stocks.length === 0) {
      return null;
    }
    return {
      stocks: parsed.stocks,
      fetchedAt: typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function createNseStockCacheService(deps: NseStockCacheDependencies = {}) {
  const nse = new NseIndia();
  const redisStore = deps.redisStore ?? defaultRedisStore;
  const nowFn = deps.nowFn ?? (() => Date.now());

  const fetchFromNse =
    deps.fetchFromNse ??
    (async (indexName: string): Promise<StockQuote[]> => {
      const raw = await nse.getEquityStockIndices(indexName);
      return normalizeNsePayload(raw);
    });

  const marketTtlSeconds =
    deps.marketTtlSeconds ??
    parsePositiveInt(process.env.NSE_CACHE_TTL_MARKET_SECONDS, 180); // 3 min during market hours
  const offMarketTtlSeconds =
    deps.offMarketTtlSeconds ??
    parsePositiveInt(process.env.NSE_CACHE_TTL_OFF_MARKET_SECONDS, 1800); // 30 min off-market
  const staleTtlSeconds =
    deps.staleTtlSeconds ??
    parsePositiveInt(process.env.NSE_CACHE_STALE_TTL_SECONDS, 86_400); // 24h stale safety net
  const minRefreshCooldownSeconds =
    deps.minRefreshCooldownSeconds ??
    parsePositiveInt(process.env.NSE_MIN_REFRESH_COOLDOWN_SECONDS, 30);

  // Local L1 fallback cache (works even when Redis is unconfigured or temporarily unreachable)
  const memoryCache = new Map<string, MemoryCacheEntry>();
  const memoryStaleCache = new Map<string, MemoryCacheEntry>();

  // Request coalescing map to prevent thundering herd on cache miss
  const inFlightFetches = new Map<string, Promise<CachedStockResult>>();

  function getKeys(indexName: string) {
    const normalized = indexName.trim().toUpperCase();
    const primaryKey = `${CACHE_KEY_PREFIX}${normalized}`;
    const staleKey = `${primaryKey}${STALE_SUFFIX}`;
    return { primaryKey, staleKey };
  }

  function getActiveTtl(timestampMs: number): { ttlSeconds: number; marketOpen: boolean } {
    const marketOpen = isIndianMarketOpen(timestampMs);
    return {
      ttlSeconds: marketOpen ? marketTtlSeconds : offMarketTtlSeconds,
      marketOpen,
    };
  }

  function readMemory(map: Map<string, MemoryCacheEntry>, key: string, nowMs: number): CachedStockPayload | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      map.delete(key);
      return null;
    }
    return entry.payload;
  }

  function writeMemory(
    map: Map<string, MemoryCacheEntry>,
    key: string,
    payload: CachedStockPayload,
    ttlSeconds: number,
    nowMs: number
  ) {
    map.set(key, {
      payload,
      expiresAt: nowMs + ttlSeconds * 1000,
    });
  }

  async function readStaleFallback(staleKey: string, nowMs: number): Promise<CachedStockPayload | null> {
    const fromRedis = safeParseCachedPayload(await redisStore.get(staleKey));
    if (fromRedis) return fromRedis;
    return readMemory(memoryStaleCache, staleKey, nowMs);
  }

  async function getIndexStocks(
    indexName: string = DEFAULT_INDEX,
    options: { forceRefresh?: boolean } = {}
  ): Promise<CachedStockResult> {
    const nowMs = nowFn();
    const { primaryKey, staleKey } = getKeys(indexName);
    const { ttlSeconds, marketOpen } = getActiveTtl(nowMs);

    // 1. Try fresh cache unless forceRefresh is requested (with anti-abuse cooldown)
    const cachedFromRedis = safeParseCachedPayload(await redisStore.get(primaryKey));
    const cachedFromMemory = cachedFromRedis ? null : readMemory(memoryCache, primaryKey, nowMs);
    const existingFresh = cachedFromRedis ?? cachedFromMemory;
    const existingSource: StockCacheSource | null = cachedFromRedis
      ? "redis"
      : cachedFromMemory
        ? "memory"
        : null;

    if (existingFresh && existingSource) {
      if (!options.forceRefresh) {
        // Keep local L1 warm when reading from Redis
        if (existingSource === "redis") {
          writeMemory(memoryCache, primaryKey, existingFresh, Math.min(ttlSeconds, 60), nowMs);
        }
        return {
          stocks: existingFresh.stocks,
          source: existingSource,
          cached: true,
          stale: false,
          fetchedAt: existingFresh.fetchedAt,
          ttlSeconds,
          marketOpen,
        };
      }

      // Enforce cooldown on forceRefresh so users cannot spam live NSE hits
      const fetchedAtMs = Date.parse(existingFresh.fetchedAt);
      if (
        Number.isFinite(fetchedAtMs) &&
        nowMs - fetchedAtMs < minRefreshCooldownSeconds * 1000
      ) {
        return {
          stocks: existingFresh.stocks,
          source: existingSource,
          cached: true,
          stale: false,
          fetchedAt: existingFresh.fetchedAt,
          ttlSeconds,
          marketOpen,
        };
      }
    }

    // 2. Coalesce concurrent cache misses so only 1 live NSE request runs at a time
    const inFlight = inFlightFetches.get(primaryKey);
    if (inFlight) {
      return inFlight;
    }

    const fetchPromise = (async (): Promise<CachedStockResult> => {
      try {
        const stocks = await fetchFromNse(indexName);
        const fetchedAt = new Date(nowFn()).toISOString();
        const payload: CachedStockPayload = { stocks, fetchedAt };
        const serialized = JSON.stringify(payload);
        const writeNow = nowFn();

        // Populate both Redis (shared across instances) and L1 in-memory cache
        writeMemory(memoryCache, primaryKey, payload, ttlSeconds, writeNow);
        writeMemory(memoryStaleCache, staleKey, payload, staleTtlSeconds, writeNow);

        await Promise.all([
          redisStore.set(primaryKey, serialized, ttlSeconds),
          redisStore.set(staleKey, serialized, staleTtlSeconds),
        ]);

        return {
          stocks,
          source: "nse-live",
          cached: false,
          stale: false,
          fetchedAt,
          ttlSeconds,
          marketOpen,
        };
      } catch (err) {
        // 3. Stale fallback if NSE throttles or is temporarily unreachable
        const stalePayload = await readStaleFallback(staleKey, nowFn());
        if (stalePayload) {
          console.warn(
            `⚠️ [NSE Cache] Live NSE fetch failed for "${indexName}" — serving stale cached snapshot from ${stalePayload.fetchedAt}`
          );
          return {
            stocks: stalePayload.stocks,
            source: "stale-fallback",
            cached: true,
            stale: true,
            fetchedAt: stalePayload.fetchedAt,
            ttlSeconds,
            marketOpen,
          };
        }
        throw err;
      } finally {
        inFlightFetches.delete(primaryKey);
      }
    })();

    inFlightFetches.set(primaryKey, fetchPromise);
    return fetchPromise;
  }

  async function getCacheHealth(indexName: string = DEFAULT_INDEX) {
    const nowMs = nowFn();
    const { primaryKey, staleKey } = getKeys(indexName);
    const { ttlSeconds, marketOpen } = getActiveTtl(nowMs);
    const redisStatus = redisStore.getStatus();

    const redisEntry = safeParseCachedPayload(await redisStore.get(primaryKey));
    const memoryEntry = readMemory(memoryCache, primaryKey, nowMs);
    const staleEntry = await readStaleFallback(staleKey, nowMs);

    return {
      index: indexName,
      redis: redisStatus,
      marketOpen,
      activeTtlSeconds: ttlSeconds,
      hasFreshCache: Boolean(redisEntry || memoryEntry),
      hasStaleBackup: Boolean(staleEntry),
      lastFetchedAt: (redisEntry ?? memoryEntry ?? staleEntry)?.fetchedAt ?? null,
    };
  }

  function clearMemoryCache() {
    memoryCache.clear();
    memoryStaleCache.clear();
  }

  return {
    getIndexStocks,
    getCacheHealth,
    clearMemoryCache,
  };
}

export const nseStockCacheService = createNseStockCacheService();
