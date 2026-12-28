// Read-only offline release gate. Redirect stdout to a Helm values overlay.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const { parse } = createRequire(new URL("../../../MemoryProxy/package.json", import.meta.url))("yaml");
const chart = parse(readFileSync(new URL("./chart/Chart.yaml", import.meta.url), "utf8"));
const refs = parse(readFileSync(new URL("./chart/values.yaml", import.meta.url), "utf8")).images;
const run = (bin, ...args) => execFileSync(bin, args, { encoding: "utf8" }).trim();
const revision = run("git", "rev-parse", "HEAD");
const images = {};
const components = {};
for (const name of ["core", "proxy", "hub"]) {
  const ref = process.env["IMAGE_" + name.toUpperCase()] || refs[name];
  const info = JSON.parse(run("docker", "image", "inspect", "--format",
    '{"id":{{json .Id}},"digests":{{json .RepoDigests}},"revision":{{json (index .Config.Labels "org.opencontainers.image.revision")}}}', ref));
  const repo = ref.split("@")[0].replace(/:[^/]+$/, "");
  const pin = info.digests?.find(d => d.startsWith(repo + "@sha256:"));
  if (!pin || !/@sha256:[a-f0-9]{64}$/.test(pin) || !/^[a-f0-9]{40}$/.test(info.revision))
    throw new Error(name + " requires a registry digest and OCI revision label");
  if (process.env["REVISION_" + name.toUpperCase()] !== info.revision)
    throw new Error(name + " revision does not match the approved REVISION_" + name.toUpperCase());
  images[name] = pin;
  components[name] = { revision: info.revision, imageId: info.id };
}
// Only inspect the offline image. No mounts, no network, no startup side effects.
run("docker", "run", "--pull=never", "--rm", "--read-only", "--network", "none",
  "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--entrypoint", "node", images.proxy,
  "-e", `const read = f => require("fs").readFileSync("/app/src/" + f + ".ts", "utf8");
  if (!read("server").includes("/internal/diagnostics") || !read("server").includes("/health/ready") ||
      !read("server").includes("/knowledge-bridge/*") ||
      !read("injection/injectors/knowledge-tools-injector").includes("/knowledge-bridge/v3") ||
      !read("knowledge/knowledge-bridge").includes("listAgentKnowledgeIds") ||
      !read("knowledge/knowledge-bridge").includes("toolsToken")) throw Error("Proxy lacks P0 Knowledge integration");`);
console.log(JSON.stringify({ images, release: { version: chart.appVersion, chart: chart.version, revision, components } }, null, 2));
