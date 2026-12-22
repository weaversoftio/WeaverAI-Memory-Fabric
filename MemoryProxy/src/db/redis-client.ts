/**
 * Shared Redis client factory used by both routing and Injection layers.
 *
 * One ioredis instance per process; lazy-connect with retry.
 * Callers receive `Redis | null` — null means Redis is unavailable
 * and they should use their SQLite / Null fallback.
 */
import Redis from "ioredis";
import { installOfflineGrace, redisRecoveryOptions } from "./redis-recovery.js";
import type { RedisConfig } from "../types.js";

let _client: Redis | null = null;
let _failed = false;

export function getRedisClient(config: RedisConfig): Redis | null {
  if (_client) return _client;
  if (_failed || !config.enabled) return null;

  try {
    if (config.url) {
      _client = new Redis(config.url, {
        ...redisRecoveryOptions(),
      });
    } else {
      _client = new Redis({
        host: config.host || "127.0.0.1",
        port: config.port || 6379,
        password: config.password || undefined,
        db: config.db ?? 0,
        ...redisRecoveryOptions(),
      });
    }

    installOfflineGrace(_client);
    // Keep the same client through initial failures so existing callers recover.
    _client.on("error", () => { /* command failures reach callers */ });
    void _client.connect().catch(() => { /* retryStrategy owns recovery */ });
    return _client;
  } catch {
    _failed = true;
    return null;
  }
}

/** Reset singleton (tests only). */
export function __resetRedisClientForTests(): void {
  if (_client) {
    try { _client.disconnect(); } catch { /* ignore */ }
  }
  _client = null;
  _failed = false;
}
