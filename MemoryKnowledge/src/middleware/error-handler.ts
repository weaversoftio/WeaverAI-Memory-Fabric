/**
 * Error handler middleware — catches unhandled exceptions and returns ApiResponseEnvelope.
 */

import type { Context } from "hono";
import { wrapError } from "../api-helpers.js";
import { createLogger } from "../logger.js";

const log = createLogger("error-handler");

export function errorHandler(_err: Error, c: Context) {
  log.error("Unhandled Knowledge API error");
  return c.json(wrapError(500, "Internal Knowledge API error"), 500);
}
