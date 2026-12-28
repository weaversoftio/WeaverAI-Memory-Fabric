import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

test("verify a synthetic bundle without Docker and reject changed image bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "wamf-bundle-"));
  const script = fileURLToPath(new URL("./offline.mjs", import.meta.url));
  try {
    const components = {};
    const images = {};
    for (const name of ["core", "hub", "proxy"]) {
      components[name] = { revision: "a".repeat(40) };
      images[name] = name + "@sha256:" + "0".repeat(64);
    }
    const manifest = JSON.stringify({ images, release: { components, revision: "a".repeat(40), version: "test" } });
    const lines = ["manifest.json", "chart.tgz", "offline.mjs", "P0-upgrade.md", "P1-operations.md",
      "core.tar", "hub.tar", "proxy.tar"].map(name => {
        const path = join(dir, name);
        writeFileSync(path, name === "manifest.json" ? manifest : name);
        return createHash("sha256").update(readFileSync(path)).digest("hex") + "  " + name;
      });
    writeFileSync(join(dir, "SHA256SUMS"), lines.join("\n") + "\n");
    const verify = () => spawnSync(process.execPath, [script, "verify", dir], { encoding: "utf8" });
    assert.equal(verify().status, 0);
    writeFileSync(join(dir, "hub.tar"), "changed");
    const failure = verify();
    assert.notEqual(failure.status, 0);
    assert.match(failure.stderr, /checksum mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
