/** All Knowledge API operations require a service credential. */
import { timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { wrapError } from "../api-helpers.js";
import { createLogger } from "../logger.js";

const log = createLogger("auth");

export interface KnowledgeAuthConfig {
  serviceKey: string;
  toolsKey?: string;
}

/**
 * Timing-safe string comparison. When lengths differ it still does a comparison against itself,
 * to avoid leaking the key length through response timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/** Pure function: check whether the Authorization header is `Bearer <serviceKey>`. */
export function verifyBearer(authHeader: string | undefined, serviceKey: string): boolean {
  if (!authHeader) return false;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authHeader);
  if (!m) return false;
  return safeEqual(m[1], serviceKey);
}

/** Mounted on the entire Knowledge API sub-app. */
export function createServiceAuthMiddleware(
  cfg: KnowledgeAuthConfig,
  apiPrefix: string,
): MiddlewareHandler {
  return async (c, next) => {
    if (!cfg.serviceKey.trim()) return c.json(wrapError(503, "Knowledge service key required"), 503);
    const bearer = c.req.header("authorization");
    if (verifyBearer(bearer, cfg.serviceKey)) return next();
    if (cfg.toolsKey?.trim() && c.req.method === "POST" &&
        (c.req.path === apiPrefix + "/tools/list" || c.req.path === apiPrefix + "/tools/call") &&
        verifyBearer(bearer, cfg.toolsKey)) return next();

    log.warn(`rejected unauthenticated request: ${c.req.method}`);
    return c.json(wrapError(401, "unauthorized: valid service key required"), 401);
  };
}
