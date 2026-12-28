import { buildCtx, isCallerSystemAdmin, okEnvelope } from '../knowledge/common.js';
import { respondControlError, respondEnvelope } from '../../envelope.js';
import { validatePanelMetaHeaders } from '../../middleware/validate-panel-headers.js';
import type { Hono } from 'hono';
import type { PanelDeps } from '../../../panel-deps.js';

export function registerHealthRoutes(app: Hono): void {
  app.get('/health', (c) => c.json({ status: 'ok' }));
}

export function registerMetaInstanceRoutes(api: Hono, deps: PanelDeps): void {
  api.post('/meta/integration-diagnostics', validatePanelMetaHeaders(deps), async c => {
    const ctx = buildCtx(c);
    c.header('Cache-Control', 'no-store');
    if (ctx.instanceId !== (process.env.WAMF_DIAGNOSTICS_INSTANCE || 'default') ||
        !(await isCallerSystemAdmin(deps, ctx))) return respondControlError(c, 403, 'ADMIN_REQUIRED');
    const base = process.env.WAMF_DIAGNOSTICS_PROXY;
    const key = process.env.WAMF_DIAGNOSTICS_KEY;
    if (!base || !key) return respondControlError(c, 503, 'DIAGNOSTICS_DISABLED');
    try {
      const res = await fetch(new URL('/internal/diagnostics', base), {
        headers: { authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) return respondControlError(c, 502, 'PROXY_DIAGNOSTICS_UNAVAILABLE');
      const { checkedAt, checks: rows, version, revision } = await res.json() as Record<string, unknown>;
      if (!Array.isArray(rows) || typeof version !== 'string' || typeof revision !== 'string' ||
          typeof checkedAt !== 'string') throw new Error('Invalid report');
      const checks = rows.map(({ name, state, guidance, lastSuccess, failedAt, lastError }) =>
        ({ name, state, guidance, lastSuccess, failedAt, lastError }));
      return respondEnvelope(c, okEnvelope(c, {
        checkedAt, checks, version, revision,
        hub: process.env.WAMF_HUB_REVISION || 'unknown',
        core: process.env.WAMF_CORE_REVISION || 'unknown',
      }));
    } catch {
      return respondControlError(c, 502, 'PROXY_DIAGNOSTICS_UNAVAILABLE');
    }
  });
  api.get('/meta/instances', (c) => {
    return c.json({
      instances: deps.instanceRegistry.listPublic(),
      // Panel-level feature switches ride along with the instance list (no new endpoint):
      // whether the "Observability" entry is open is controlled by the deployer via PANEL_FEATURE_ANALYTICS_ENABLED,
      // off by default; once enabled, the frontend combines it with the CH probe result of /api/v1/analytics/config
      // to decide whether the menu/route is finally visible.
      capabilities: { analyticsEnabled: deps.config.featureAnalyticsEnabled },
    });
  });
}
