import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { registerMetaInstanceRoutes } from '../src/panel/http/routes/meta/instances.js';
import type { PanelDeps } from '../src/panel/panel-deps.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('checks instance admin privileges before contacting the proxy and only passes report fields', async () => {
  vi.stubEnv('WAMF_DIAGNOSTICS_INSTANCE', 'first');
  vi.stubEnv('WAMF_DIAGNOSTICS_PROXY', 'http://proxy.test');
  vi.stubEnv('WAMF_DIAGNOSTICS_KEY', 'fixture');
  let role = 'normal';
  const deps = {
    instanceRegistry: { resolve: (id: string) => ({ instance_id: id }) },
    metaKernel: { invoke: async () => ({ code: 0, data: { valid: true, user: { user_id: 'user', user_type: role } } }) },
  } as unknown as PanelDeps;
  const api = new Hono();
  registerMetaInstanceRoutes(api, deps);
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    checkedAt: '2026-01-01', version: 'test', revision: 'unknown', checks: [], secret: 'must-not-appear',
  }));
  const call = (id: string) => api.request('/meta/integration-diagnostics', {
    method: 'POST', headers: { 'x-wamf-service-id': id, 'x-wamf-user-key': 'test' },
  });
  expect((await call('first')).status).toBe(403);
  role = 'admin';
  expect((await call('second')).status).toBe(403);
  expect(spy).not.toHaveBeenCalled();
  const response = await call('first');
  expect(response.status).toBe(200);
  expect(await response.text()).not.toContain('must-not-appear');
  expect(spy).toHaveBeenCalledOnce();
});
