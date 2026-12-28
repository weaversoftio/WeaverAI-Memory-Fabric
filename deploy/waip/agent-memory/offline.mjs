// Node 22. Build from a clean release checkout. Verify requires no Docker, Helm or npm dependencies.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const [action, directory] = process.argv.slice(2);
if (!directory || !["pack", "verify", "load"].includes(action)) {
  throw Error("Usage: node offline.mjs pack|verify|load DIRECTORY");
}
const root = resolve(directory);
const run = (bin, ...args) => execFileSync(bin, args, { encoding: "utf8", cwd: here }).trim();
const images = ["core", "hub", "proxy"];
const files = ["manifest.json", "chart.tgz", "offline.mjs", "P0-upgrade.md", "P1-operations.md",
  ...images.map(name => name + ".tar")];
async function checksum(name) {
  const file = join(root, name);
  if (!lstatSync(file).isFile()) throw Error("Expected a regular file: " + name);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") + "  " + name;
}
async function sums() {
  const lines = [];
  for (const name of files) lines.push(await checksum(name));
  return lines.join("\n") + "\n";
}

if (action === "pack") {
  if (run("git", "status", "--porcelain")) throw Error("Package only a clean release checkout");
  run(process.execPath, "verify-chart.mjs");
  const manifest = JSON.parse(run(process.execPath, "release-manifest.mjs"));
  mkdirSync(root); // Fail if a previous bundle exists.
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest, null, 2));
  for (const name of ["offline.mjs", "P0-upgrade.md", "P1-operations.md"]) {
    copyFileSync(join(here, name), join(root, name));
  }
  run("helm", "package", "chart", "--destination", root);
  const tar = readdirSync(root).find(name => name.endsWith(".tgz"));
  if (!tar) throw Error("Chart packaging failed");
  const { renameSync } = await import("node:fs");
  renameSync(join(root, tar), join(root, "chart.tgz"));
  for (const name of images) run("docker", "image", "save", "--output", join(root, name + ".tar"), manifest.images[name]);
  writeFileSync(join(root, "SHA256SUMS"), await sums());
}
if (readFileSync(join(root, "SHA256SUMS"), "utf8") !== await sums()) throw Error("Bundle checksum mismatch");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
for (const name of images) {
  if (!/^.+@sha256:[a-f0-9]{64}$/.test(manifest.images[name]) ||
      !/^[a-f0-9]{40}$/.test(manifest.release.components[name].revision)) throw Error("Invalid component: " + name);
}
runIfLoading();
function runIfLoading() {
  if (action !== "load") return;
  for (const name of images) {
    run("docker", "image", "load", "--input", join(root, name + ".tar"));
  }
}
console.log("Verified bundle " + manifest.release.version + " (" + manifest.release.revision + ")");
