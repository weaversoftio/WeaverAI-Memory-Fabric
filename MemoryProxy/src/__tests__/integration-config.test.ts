import { describe, expect, it } from "vitest";
import { renderKnowledgeToolsBlock } from "../injection/injectors/knowledge-tools-injector.js";
import { DEFAULT_CONFIG } from "../config.js";
import { knowledgeIssue, validateIntegrationConfig } from "../integration-config.js";

describe("bridge configuration", () => {
  it.each(["", "https://10.2.3.4", "https://hub.ns.svc", "https://hub.ns.svc.cluster.local",
    "http://proxy.example.org", "https://user@proxy.example.org", "https://proxy.example.org/?token=x"])
  ("rejects unsuitable external origins (%s)", gateway => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.injection.externalGatewayUrl = gateway;
    expect(() => validateIntegrationConfig(cfg, true)).toThrow("externalGatewayUrl");
  });

  it("permits local fallback and shared HTTPS gateways", () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    validateIntegrationConfig(cfg, false);
    cfg.injection.externalGatewayUrl = "https://proxy.example.org:8443";
    validateIntegrationConfig(cfg, true);
  });

  it("advertises only the current proxy even with historical graph and Wiki URLs", () => {
    const text = renderKnowledgeToolsBlock((["wiki", "code-graph"] as const).map(type => ({
      type, knowledge_id: type + "-fixture", service_url: "http://old-hub.invalid:8424/v3",
      name: type, summary: null, team_id: "team", user_id: null, created_at: "", updated_at: "",
    })), "https://gateway.example.org/");
    expect(text).toContain("https://gateway.example.org/knowledge-bridge/v3");
    expect(text).not.toContain("old-hub.invalid");
  });

  it("reports separate discovery and tools configuration failures", () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    expect(knowledgeIssue(cfg)).toContain("enabled");
    cfg.knowledge.enabled = true;
    expect(knowledgeIssue(cfg)).toContain("serviceToken");
    cfg.knowledge.serviceToken = "core";
    expect(knowledgeIssue(cfg)).toContain("toolsToken");
    cfg.knowledge.toolsToken = "hub";
    expect(knowledgeIssue(cfg)).toBeUndefined();
    cfg.knowledge.toolsEndpoint = "bad";
    expect(knowledgeIssue(cfg)).toContain("toolsEndpoint");
  });
});
