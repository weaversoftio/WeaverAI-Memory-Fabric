import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const limit = 1024 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function sealTrace(key: string, request: string, response: string) {
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error("Invalid session trace key.");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), nonce);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({ request, response }), "utf8"), cipher.final()]);
  return { nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: encrypted.toString("base64") };
}

// Operator-only trace sink. No headers, URLs, raw identifiers or plaintext bodies.
export async function tracedFetch(protocol: string, space: string | undefined, session: string | undefined,
  url: string, options: RequestInit): Promise<Response> {
  const dir = process.env.WAMF_TRACE_DIR;
  if (!dir || !isAbsolute(dir) || !space || !session) return fetch(url, options);
  const key = process.env.WAMF_TRACE_BODY_KEY;
  const request = typeof options.body === "string" ? options.body : "";
  const requestBytes = Buffer.byteLength(request);
  const capture = !!key && /^[a-f0-9]{64}$/i.test(key) && requestBytes <= limit;
  const start = Date.now();
  const id = randomUUID();
  const tenant = digest(space);
  const file = join(dir, tenant + "-" + new Date(start).toISOString().slice(0, 10) + ".jsonl");
  let status = 0;
  let responseBytes = 0;
  let finished = false;
  const parts: Buffer[] = [];
  function finish(outcome: string) {
    if (finished) return;
    finished = true;
    try {
      const body = capture && responseBytes <= limit && outcome === "complete"
        ? sealTrace(key!, request, Buffer.concat(parts).toString("utf8")) : undefined;
      const event = { id, start, protocol, status, outcome, session: digest(JSON.stringify([space, session])),
        durationMs: Date.now() - start, requestBytes, responseBytes, body };
      void appendFile(file, JSON.stringify(event) + "\n", { mode: 0o600 }).catch(() => {});
    } catch { /* Diagnostics must never break a model call. */ }
  }
  try {
    const result = await fetch(url, options);
    status = result.status;
    if (!result.body) { finish("complete"); return result; }
    const reader = result.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) { finish("complete"); controller.close(); return; }
          responseBytes += value.byteLength;
          if (capture && responseBytes <= limit) parts.push(Buffer.from(value));
          controller.enqueue(value);
        } catch (error) { finish("interrupted"); controller.error(error); }
      },
      cancel(reason) { finish("cancelled"); return reader.cancel(reason); }
    });
    return new Response(stream, { status, statusText: result.statusText, headers: result.headers });
  } catch (error) { finish("failed"); throw error; }
}
