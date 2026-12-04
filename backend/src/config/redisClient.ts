import { Redis } from "ioredis";

export interface RedisCacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<boolean>;
  isReady(): boolean;
  getStatus(): { configured: boolean; connected: boolean; status: string };
}

let redisInstance: Redis | null = null;
let initialized = false;
let lastErrorLoggedAt = 0;

function logThrottledError(message: string, err?: unknown) {
  const now = Date.now();
  if (now - lastErrorLoggedAt > 30_000) {
    lastErrorLoggedAt = now;
    console.warn(`⚠️ [Redis] ${message}`, err instanceof Error ? err.message : err || "");
  }
}

export function getRedisClient(): Redis | null {
  if (initialized) {
    return redisInstance;
  }
  initialized = true;

  const redisUrl = process.env.REDIS_URL?.trim();
  if (!redisUrl) {
    console.info("ℹ️ [Redis] REDIS_URL not set — using in-memory cache fallback.");
    return null;
  }

  try {
    const isTls = redisUrl.startsWith("rediss://");
    const client = new Redis(redisUrl, {
      // Fail fast when Redis is temporarily unavailable so HTTP routes never hang
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 5000,
      commandTimeout: 3000,
      retryStrategy(times) {
        // Exponential backoff capped at 30 seconds
        return Math.min(times * 500, 30_000);
      },
      ...(isTls ? { tls: { rejectUnauthorized: false } } : {}),
    });

    client.on("ready", () => {
      console.log("✅ [Redis] Connected and ready");
    });

    client.on("error", (err) => {
      logThrottledError("Connection/command error (falling back to in-memory cache):", err);
    });

    client.on("end", () => {
      console.warn("⚠️ [Redis] Connection closed");
    });

    redisInstance = client;
    return redisInstance;
  } catch (err) {
    logThrottledError("Failed to initialize Redis client:", err);
    return null;
  }
}

export function isRedisReady(): boolean {
  const client = getRedisClient();
  return Boolean(client && client.status === "ready");
}

export function getRedisStatus(): { configured: boolean; connected: boolean; status: string } {
  const configured = Boolean(process.env.REDIS_URL?.trim());
  if (!configured) {
    return { configured: false, connected: false, status: "unconfigured" };
  }
  const client = getRedisClient();
  const status = client?.status || "disconnected";
  return {
    configured: true,
    connected: status === "ready",
    status,
  };
}

export async function getRedisValue(key: string): Promise<string | null> {
  const client = getRedisClient();
  if (!client || client.status !== "ready") {
    return null;
  }
  try {
    return await client.get(key);
  } catch (err) {
    logThrottledError(`GET failed for key "${key}":`, err);
    return null;
  }
}

export async function setRedisValue(
  key: string,
  value: string,
  ttlSeconds: number
): Promise<boolean> {
  const client = getRedisClient();
  if (!client || client.status !== "ready") {
    return false;
  }
  try {
    const safeTtl = Math.max(1, Math.floor(ttlSeconds));
    await client.set(key, value, "EX", safeTtl);
    return true;
  } catch (err) {
    logThrottledError(`SET failed for key "${key}":`, err);
    return false;
  }
}

export async function deleteRedisValue(key: string): Promise<boolean> {
  const client = getRedisClient();
  if (!client || client.status !== "ready") {
    return false;
  }
  try {
    await client.del(key);
    return true;
  } catch (err) {
    logThrottledError(`DEL failed for key "${key}":`, err);
    return false;
  }
}

export async function closeRedis(): Promise<void> {
  if (redisInstance) {
    try {
      await redisInstance.quit();
    } catch {
      redisInstance.disconnect();
    } finally {
      redisInstance = null;
      initialized = false;
    }
  }
}

export const defaultRedisStore: RedisCacheStore = {
  get: getRedisValue,
  set: setRedisValue,
  del: deleteRedisValue,
  isReady: isRedisReady,
  getStatus: getRedisStatus,
};
