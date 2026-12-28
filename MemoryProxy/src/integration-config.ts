import type { ProxyConfig } from "./types.js";

function httpEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
      !url.search && !url.hash && !/[\s'"\x60]/.test(value);
  } catch { return false; }
}

export function knowledgeIssue(config: ProxyConfig): string | undefined {
  const k = config.knowledge;
  if (!k.enabled) return "knowledge.enabled is false";
  if (!k.serviceToken?.trim()) return "knowledge.serviceToken is missing";
  if (!k.toolsToken?.trim()) return "knowledge.toolsToken is missing (Hub service key)";
  if (!httpEndpoint(k.endpoint)) return "knowledge.endpoint must be a Core HTTP(S) URL";
  if (!httpEndpoint(k.toolsEndpoint)) return "knowledge.toolsEndpoint must be a Hub HTTP(S) URL";
}

export function validateIntegrationConfig(config: ProxyConfig, external: boolean): void {
  if (process.env.WAMF_REQUIRE_SHARED_SESSIONS === "true" &&
      (!config.redis.enabled || config.storage.enabled || !/^rediss?:\/\//.test(config.redis.url || "") ||
       !(process.env.WAMF_BRIDGE_SIGNING_KEY || config.admin.apiKey))) {
    throw new Error("Shared sessions require Redis URL, storage.enabled=false and shared bridge signing key");
  }
  const gateway = config.injection.externalGatewayUrl;
  if (external && (!gateway || !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[0-9]+)?\/?$/i.test(gateway) ||
      !httpEndpoint(gateway) || /(?:\.svc|\.local|\.localhost|\.\d+)$/.test(new URL(gateway).hostname))) {
    throw new Error("External clients require injection.externalGatewayUrl with an external HTTPS DNS origin");
  }
  if (gateway && !httpEndpoint(gateway)) throw new Error("Invalid injection.externalGatewayUrl");
  if (!config.injection.enabled) return;
  if (!gateway) console.warn("[injection] Local address fallback. Set injection.externalGatewayUrl for external clients.");
  if (config.injection.injectors.includes("knowledge")) {
    const issue = knowledgeIssue(config);
    if (issue) console.warn("[injection] Knowledge injector skipped: " + issue);
  }
}
