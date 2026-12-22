# Memory Fabric feature guide

These changes extend the existing Core, Proxy and Panel. Build all three from the updated source. A container overlay that copies only individual files from an older release will omit the new modules. No database migration is required.

## Panel imports

In **Wiki > Add document**, choose Markdown, text, DOCX, PPTX, XLSX or PDF. Preview shows the first 12,000 characters. Office documents and PDFs become plain text with a .txt suffix before upload. The original binary stays in the browser. This is text extraction without OCR, visual layout, embedded images or formula evaluation. For spreadsheets, review cached values before importing.

Public GitHub import accepts a raw.githubusercontent.com URL ending in .md, .markdown or .txt, without credentials, query parameters or redirects. This downloads one snapshot from the browser and adds it to the upload list. Prefer a commit-specific URL for reproducibility. Preview untrusted material before adding it to shared knowledge. The browser contacts GitHub only when you choose this option.

In **Skills > Import > ZIP archives**, select or drop up to 20 archives, with one SKILL.md per package. All resources must sit under that skill's directory. Each package uses the existing create operation. Check the per-file report and select Done to refresh. Archive validation checks paths, duplicate entries, sizes, encryption, symbolic links and common credential filenames. Review scripts and instructions separately. The importer does not perform malware scanning. Existing server upload limits still apply.

## Optional Proxy features

Set these variables on the Proxy process and restart it. Leaving them unset preserves the existing defaults.

| Variable | Effect |
| --- | --- |
| WAMF_DYNAMIC_SKILLS=1 | Search the existing skill catalogue on each turn through the configured Core routing mode. The model still uses the existing skill_view tool. |
| WAMF_DEFAULTS_DIR | Absolute private directory for per-space, per-user session preferences. Use a persistent volume for restart persistence. |
| WAMF_TRACE_DIR | Existing absolute private directory for operator-only daily JSONL files grouped by hashed space. |
| WAMF_TRACE_BODY_KEY | Optional 64 hex characters representing 32 random bytes from a secret manager. Enables encrypted request and response bodies for completed calls up to 1 MiB per side. |

### Session defaults

After selecting an agent, send `mem:default-save`. Use `mem:default-lock` to prevent changes, `mem:default-unlock` before editing, and `mem:default-clear` to remove the preference. Use `mem:session-reset` to select a different binding for the current conversation. The normal session picker rechecks team, agent and task access on initialization. Explicit presets take precedence. Preferences store identifiers and a lock flag only. File changes serialize within one Proxy process. Multiple replicas with separate disks can have different preferences.

### Trace operations

Keep both directories outside any web root with service-account-only access. Ensure write access before enabling tracing. Configure external file rotation, expiry and disk limits. Trace writes are best effort. Metadata includes pseudonymous session ID, protocol, HTTP status, duration, outcome and byte counts for instrumented calls with space and session identifiers. Body capture is off by default. Request and response content can contain secrets or personal data even though HTTP headers are excluded. Only enable capture under an appropriate data handling policy.

Encrypted entries store AES-256-GCM ciphertext, nonce and authentication tag as Base64 fields under body. Decrypted JSON contains request and response strings, including server-sent events for streaming replies. Preserve key versions separately when rotating. The panel does not display trace files.

## Core prompt replacement

Use the existing authenticated `/v3/memory-prompt/create` endpoint with the optional mode field.

```json
{
  "name": "Decision focus",
  "layer": "l2",
  "mode": "replace",
  "prompt": "Prioritize approved decisions, owners and evidence."
}
```

Apply the resulting prompt through the existing scope settings. The default mode is append. Replacement changes only the selected guidance within L1, L2 or L3. The immutable ID prefix mp-r- distinguishes replacement records. To change modes, create a new record. Replacement strategies have a 2,000-character limit and a content filter. Treat prompt editing as a trusted administrative capability. The filter cannot guarantee protection against all prompt injection.
