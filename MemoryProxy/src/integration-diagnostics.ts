import type { ProxyConfig } from "./types.js";
import { isKnowledgeRegistered } from "./injection/index.js";
import { knowledgeIssue } from "./integration-config.js";
import { getRedisClient } from "./db/redis-client.js";

type State = "available" | "configured" | "disabled" | "failed" | "unknown";
type History = { lastSuccess?: string; lastError?: string; failedAt?: string };
type Check = History & { name: string; state: State; guidance: string };
type Bridge = "Memory" | "Skills" | "Knowledge";

export function sharedSessionsReady(config: ProxyConfig): boolean {
  return !config.storage.enabled && config.redis.enabled && getRedisClient(config.redis)?.status === "ready";
}

export function createIntegrationDiagnostics(config: ProxyConfig) {
  // Per-process observations only. Never store identifiers, request data or remote error strings.
  const history = new Map<string, History>();
  function record(name: string, status: number) {
    const event = history.get(name) ?? {};
    const now = new Date().toISOString();
    if (status >= 200 && status < 300) event.lastSuccess = now;
    else {
      event.lastError = status === 0 ? "Connection failed" : "HTTP " + status;
      event.failedAt = now;
    }
    history.set(name, event);
  }

  async function bridge(name: Bridge, response: Promise<Response>) {
    try {
      const result = await response;
      record(name + " Bridge", result.status);
      return result;
    } catch (err) {
      record(name + " Bridge", 0);
      throw err;
    }
  }

  async function report() {
    const checks: Check[] = [];
    const add = (name: string, state: State, guidance: string) => {
      const h = history.get(name);
      if (h && (state === "configured" || state === "unknown")) {
        state = h.failedAt && (!h.lastSuccess || h.failedAt >= h.lastSuccess) ? "failed" : "available";
      }
      checks.push({ name, state, guidance, ...h });
    };
    const configured = (name: string, enabled: boolean, guidance: string) =>
      add(name, enabled ? "configured" : "disabled", guidance);
    async function health(name: string, url: string): Promise<Check> {
      let status = 0;
      try {
        const res = await fetch(new URL("/health", url), { redirect: "error", signal: AbortSignal.timeout(2500) });
        status = res.status;
        await res.body?.cancel();
      } catch { /* Return a fixed category only. */ }
      record(name, status);
      const ok = status >= 200 && status < 300;
      return { name, state: ok ? "available" : "failed", ...history.get(name),
        guidance: ok ? "Process health responded. Tool permissions are checked separately." :
          "Check the internal service address, port and network policy." };
    }
    const issue = knowledgeIssue(config);
    const active = (id: string) => config.injection.enabled && config.injection.injectors.includes(id);
    for (const [name, enabled] of [
      ["Memory Bridge", active("wamf-memory") && config.wamf.enabled && config.wamf.memory.enabled],
      ["Skills Bridge", active("skill") && !!config.coreSkill.serviceToken],
      ["Knowledge Bridge", active("knowledge") && !issue],
    ] as const) {
      const h = history.get(name);
      const failed = h?.failedAt && (!h.lastSuccess || h.failedAt >= h.lastSuccess);
      add(name, !enabled ? "disabled" : failed ? "failed" : h?.lastSuccess ? "available" : "configured",
        failed ? "Check session identity, allocation and service credentials." : "Use a signed agent request to verify tool access.");
    }
    checks.push(...await Promise.all([health("Core", config.knowledge.endpoint), health("Knowledge Hub", config.knowledge.toolsEndpoint)]));
    const registered = isKnowledgeRegistered(config);
    add("Knowledge injector", !active("knowledge") ? "disabled" : issue || registered === false ? "failed" :
      registered ? "available" : "configured",
      issue ?? (registered ? "Registered in the active injection pipeline." :
        "Start an agent session to initialize the injection pipeline."));
    configured("External gateway", !!config.injection.externalGatewayUrl, "Verify DNS and TLS from an agent workstation.");
    configured("Session initialization", config.sessionInit.enabled, "Start a new agent session to verify sign-in.");
    add("Shared sessions", !config.redis.enabled ? "disabled" : sharedSessionsReady(config) ? "available" : "failed",
      "Replicas require a dedicated shared Redis database.");
    for (const name of ["Agent allocation", "Code Graph", "Wiki"]) {
      add(name, "unknown", "Check the selected agent’s allocations in an authorized session.");
    }
    configured("Extraction workers", config.extraction.enabled && !!config.extraction.extractors.length,
      "Check worker logs for recent processing. No extraction is triggered here.");
    configured("LLM", !!config.upstream.url, "Verify a normal model request. This check spends no tokens.");
    add("Embeddings", "unknown", "Check the embedding provider in Core. No content is submitted.");
    return { checkedAt: new Date().toISOString(), checks,
      version: process.env.WAMF_PROXY_VERSION || "unknown", revision: process.env.WAMF_PROXY_REVISION || "unknown" };
  }
  return { bridge, report, record };
}
