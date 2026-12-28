// Offline regression checks. Keep generated Secrets in memory and out of test output.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const { parseAllDocuments, parse } = createRequire(new URL("../../../MemoryProxy/package.json", import.meta.url))("yaml");
const chart = fileURLToPath(new URL("./chart", import.meta.url));
const valid = "https://proxy.example.org";
function render(gateway, external = true, upgrade = false, replicas = 1, redis = "") {
  const result = spawnSync("helm", ["template", "test", chart,
    "--set-string", "publicUrls.proxy=" + gateway, "--set", "externalClients=" + external,
    "--set", "proxyReplicas=" + replicas, "--set-string", "sessionRedisSecret=" + redis,
    "--set-string", "serviceId=tenant-a", ...(upgrade ? ["--is-upgrade"] : [])], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (replicas > 1 && !redis && result.stderr.includes("sessionRedisSecret")) return;
    if (external && gateway !== valid && result.stderr.includes("publicUrls.proxy")) return;
    throw new Error("Unexpected Helm failure");
  }
  if (replicas > 1 && !redis) throw new Error("Replicas without Redis accepted");
  if (external && gateway !== valid) throw new Error("Invalid public gateway accepted");
  const manifests = parseAllDocuments(result.stdout).map(d => d.toJS());
  const secret = manifests.find(m => m?.stringData?.["proxy-config.yaml"])?.stringData;
  const cfg = parse(secret["proxy-config.yaml"]);
  if (!secret["bridge-signing-key"] || !secret["diagnostics-key"] ||
      cfg.redis.enabled !== Boolean(redis) || JSON.parse(secret["metadata-instances.json"]).instances[0].id !== "tenant-a" ||
      !cfg.knowledge.enabled || !cfg.knowledge.toolsToken ||
      cfg.knowledge.toolsToken !== secret["knowledge-tools-key"] ||
      cfg.knowledge.toolsToken === secret["knowledge-service-key"] ||
      !cfg.knowledge.serviceToken || cfg.knowledge.serviceId !== "tenant-a" ||
      cfg.wamf.serviceId !== "tenant-a" || cfg.knowledge.toolsEndpoint !== "http://test-hub:8424" ||
      cfg.injection.externalGatewayUrl !== (gateway || undefined) ||
      !["skill","knowledge","wamf-memory"].every(x => cfg.injection.injectors.includes(x)))
    throw new Error("Inconsistent proxy integration configuration");
}
for (const url of ["", "https://10.1.2.3", "https://hub.ns.svc.cluster.local", "http://proxy.example.org", valid]) render(url);
render(valid, true, true);
render("", false);
render(valid, true, true, 2);
render(valid, true, true, 2, "shared-redis");
console.log("Passed 9 chart render checks");
