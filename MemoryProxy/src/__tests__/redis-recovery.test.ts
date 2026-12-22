import Redis from "ioredis";
import { expect, it, vi } from "vitest";
import { installOfflineGrace, redisRecoveryOptions } from "../db/redis-recovery.js";
import { DEFAULT_CONFIG } from "../config.js";

it("keeps retrying with a capped delay and restores queueing after recovery", () => {
  const options = redisRecoveryOptions();
  expect(options.retryStrategy(4)).toBe(2000);
  expect(options.retryStrategy(1000)).toBe(5000);
  const client = new Redis(options);
  vi.useFakeTimers();
  try {
    installOfflineGrace(client);
    client.emit("close");
    vi.advanceTimersByTime(900);
    expect(client.options.enableOfflineQueue).toBe(true);
    client.emit("close");
    vi.advanceTimersByTime(100);
    expect(client.options.enableOfflineQueue).toBe(false);
    client.emit("ready");
    expect(client.options.enableOfflineQueue).toBe(true);
    client.emit("close");
    client.emit("ready");
    vi.advanceTimersByTime(1000);
    expect(client.options.enableOfflineQueue).toBe(true);
  } finally {
    client.disconnect();
    vi.useRealTimers();
  }
});

it("defaults to a one-hour forwarding deadline", () => {
  expect(DEFAULT_CONFIG.server.forwardTimeoutMs).toBe(3_600_000);
});
