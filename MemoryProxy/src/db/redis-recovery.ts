import type Redis from "ioredis";

/** Keep reconnecting with a bounded delay. */
export function redisRecoveryOptions() {
  return {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    retryStrategy(attempt: number) {
      return Math.min(500 * attempt, 5_000);
    },
  };
}

/** Preserve brief disconnects, then reject new commands until Redis is ready. */
export function installOfflineGrace(client: Pick<Redis, "on" | "options">) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  client.on("close", () => {
    if (timer || !client.options.enableOfflineQueue) return;
    timer = setTimeout(() => {
      client.options.enableOfflineQueue = false;
      timer = undefined;
    }, 1000);
    timer.unref?.();
  });
  client.on("ready", () => {
    clearTimeout(timer);
    timer = undefined;
    client.options.enableOfflineQueue = true;
  });
}
