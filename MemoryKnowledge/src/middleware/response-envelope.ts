/**
 * Response envelope middleware — adds access logging + request_id tracking.
 *
 * All responses are wrapped in ApiResponseEnvelope by route handlers directly
 * (via wrapOk / wrapError). This middleware handles access logging and
 * generates a request_id header if not provided.
 */

import type { MiddlewareHandler } from "hono";
import { createLogger } from "../logger.js";

const log = createLogger("http");

export function accessLog(): MiddlewareHandler {
  return async (c, next) => {
    const t0 = Date.now();
    const route = `${c.req.method} ${c.req.path}`;

    // Generate request_id if not provided
    const requestId = c.req.header("x-request-id") || crypto.randomUUID();
    c.set("requestId", requestId);

    await next();

    const ms = Date.now() - t0;
    const status = c.res.status;
    log.info(`${route} → ${status} (${ms}ms)`);
  };
}
