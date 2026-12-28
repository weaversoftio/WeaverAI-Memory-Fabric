import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Only for private, service-managed clones. Non-cone sparse checkout applies
 * these rules to tracked content too. Git objects still require private storage.
 * Generate character classes because Linux Git is case-sensitive. */
function rules(): string {
  const extra: unknown = JSON.parse(process.env.WAMF_INDEX_EXCLUSIONS || "[]");
  if (!Array.isArray(extra) || !extra.every(x => typeof x === "string" && /^[a-zA-Z0-9_.*?-]{1,128}$/.test(x))) {
    throw new Error("WAMF_INDEX_EXCLUSIONS must contain filename globs only");
  }
  const excluded: string[] = [
    ...extra.map(x => x.toLowerCase()), ".env*", "appsettings*.json", "*.pfx", "*.p12", "*.pem", "*.key", "*.jks",
    "*credentials*", "*secret*.yaml", "*secret*.yml", "*secret*.json", "secrets/",
    "node_modules/", "bin/", "obj/", "dist/", "coverage/", ".codegraph/", "codegraph.json",
  ];
  const patterns = excluded.map(pattern => "!**/" +
    pattern.replace(/[a-z]/g, c => "[" + c + c.toUpperCase() + "]"));
  return ["/*", ...patterns, ""].join("\n");
}

export async function installIndexPolicy(root: string): Promise<void> {
  const info = join(root, ".git", "info");
  await mkdir(info, { recursive: true });
  await writeFile(join(info, "sparse-checkout"), rules());
}

function digest() {
  return createHash("sha256").update(rules()).digest("hex");
}

export function policyCurrent(root: string): boolean {
  try { return readFileSync(join(root, ".git", "wamf-index-policy"), "utf8") === digest(); }
  catch { return false; }
}

export async function markPolicyCurrent(root: string): Promise<void> {
  await writeFile(join(root, ".git", "wamf-index-policy"), digest());
}
