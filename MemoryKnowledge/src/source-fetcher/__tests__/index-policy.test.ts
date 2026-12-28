import { it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { markPolicyCurrent, policyCurrent } from "../index-policy.js";
import { GitSourceFetcher } from "../git-fetcher.js";

it("excludes tracked sensitive paths on first checkout and sync", async () => {
  const root = mkdtempSync(join(tmpdir(), "wamf-policy-"));
  const previous = process.env.WAMF_INDEX_EXCLUSIONS;
  const src = join(root, "fixture");
  const dest = join(root, "managed");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args,
  ], { cwd, stdio: "pipe" });
  const denied = ["appsettings.json", "api/AppSettings.Prod.JSON", ".env", "api/.env.local",
    "api/key.pem", "src/client.PFX", "secrets/value.ts", "k8s/db-secret.yaml", "bin/output.ts"];
  try {
    git(root, "init", "-b", "main", src);
    for (const name of [...denied, "src/app.ts"]) {
      mkdirSync(dirname(join(src, name)), { recursive: true });
      writeFileSync(join(src, name), "synthetic");
    }
    git(src, "add", "-f", ".");
    git(src, "commit", "-m", "fixture");
    const fetcher = new GitSourceFetcher({ credential: null });
    // Restrict this fixture to the temporary local repository. No network or real credentials.
    fetcher.validate = url => { expect(url).toBe(src); };
    await fetcher.fetch(src, "main", dest);
    const check = () => {
      expect(existsSync(join(dest, "src/app.ts"))).toBe(true);
      expect(denied.filter(name => existsSync(join(dest, name)))).toEqual([]);
    };
    check();
    expect(policyCurrent(dest)).toBe(false);
    await markPolicyCurrent(dest);
    expect(policyCurrent(dest)).toBe(true);
    process.env.WAMF_INDEX_EXCLUSIONS = JSON.stringify(["app.ts"]);
    expect(policyCurrent(dest)).toBe(false);
    await fetcher.sync(src, "main", dest);
    expect(existsSync(join(dest, "src/app.ts"))).toBe(false);
    delete process.env.WAMF_INDEX_EXCLUSIONS;
    denied.push("src/credentials.json");
    writeFileSync(join(src, "src/credentials.json"), "synthetic");
    git(src, "add", "-f", ".");
    git(src, "commit", "-m", "new tracked file");
    await fetcher.sync(src, "main", dest);
    check();
  } finally {
    if (previous !== undefined) process.env.WAMF_INDEX_EXCLUSIONS = previous;
    else delete process.env.WAMF_INDEX_EXCLUSIONS;
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
