# MemoryMcp (memory-mcp)

## Documentation

[Connect Cursor, Cline, Claude Code or Codex](../docs/README.md)

An MCP server that gives coding agents (Claude Code, Cursor, Cline, Codex, opencode) direct read and write access to Agent Memory.

With it, the agent keeps its own model and login (your Claude subscription, Cursor plan, or API key). Memory is reached through MCP tools instead of routing the LLM through Memory Proxy.

```
Claude Code / Cursor ──(own login)──> its usual model
        │
        └── MCP (X-Memory-User-Key: sk-mem-…) ──> memory-mcp :8080 ──> WeaverAI Memory Fabric panel API ──> memory-core
```

The server is stateless and holds no secrets. Each request is made as the caller, with their own `sk-mem` key, so the WeaverAI Memory Fabric panel's normal permission checks apply: team membership, and agent ownership for edits. The key either comes with the request, or, behind the WAIP MCP proxy, is looked up from the caller's WeaverAI identity:

1. The proxy attaches `X-WAIP-Identity`: a JWT the platform signs, valid 2 minutes, for this MCP only (`aud = mcp:memory-mcp`), naming the WAIP user.
2. memory-mcp sends it to the panel's `POST /api/v1/auth/waip/exchange`. The panel verifies it against the platform's public keys (`/api/auth/jwks.json`) and answers with that person's key: the account they linked when signing in to the panel with WeaverAI, or a new account in the default SSO team. An older account that hasn't been linked yet is never claimed: the agent is told to link it in the panel first.

memory-mcp itself verifies nothing and trusts nothing in the header.

## Tools (chat memory)

| Tool | What it does | Panel endpoint |
|---|---|---|
| `memory_whoami` | Your user, the agents you own, and the default agent | `meta/auth/verify`, `meta/team/list`, `meta/agent/list` |
| `memory_search` | Keyword search in L1 facts (default) or L0 raw history | `chat-memory/search` |
| `memory_list` | List L0 / L1 / L2 / L3; read one L2 scene with `path` | `chat-memory/layer` |
| `memory_add` | Save one L1 memory right away | `chat-memory/layer-add` |
| `memory_update` | Replace an L1 memory, an L2 scene or the L3 profile | `chat-memory/layer-update` |
| `memory_delete` | Delete L1 memories or L0 messages/sessions | `chat-memory/layer-delete` |
| `memory_save_conversation` | Save messages to L0; facts are extracted into L1 in the background | `chat-memory/import` |
| `memory_project_saving` | Read or record whether the hooks save a project's conversations (asked once per project; off until the user agrees) | `meta/agent/get`, `meta/agent/update` (agent `metadata_json` → `memory_saving.projects`) |

Edits and deletes only work on agents you own. Skills, wiki and code graph tools are planned next.

### Hook endpoints (save every turn)

MCP tools only run when the model decides to call them. To save every turn and load memory at session start, the coding agent's own hooks forward their JSON input here (same headers as `/mcp`):

| Endpoint | Events | Answer |
|---|---|---|
| `POST /hooks/claude-code` | `SessionStart` (adds profile + scene index, or recent facts), `UserPromptSubmit` (saves the prompt to L0), `Stop` (saves `last_assistant_message` to L0) | Claude Code hook JSON |
| `POST /hooks/cursor` | `sessionStart` (`additional_context`), `beforeSubmitPrompt` (saves `prompt`), `postToolUse` / `postToolUseFailure` (collect tool calls for skills), `afterAgentResponse` (saves `text`), `stop` (sends the round to skill extraction) | Cursor hook JSON; `beforeSubmitPrompt` always answers `{"continue": true}` |

Turns are only saved in projects the user said yes to. A project is the client's `X-Memory-Project` header (its git remote; the plugin strips credentials) or else the hook input's `cwd` / Cursor `workspace_roots[0]`. In an undecided project the session-start context asks the agent to ask the user once and record the answer with `memory_project_saving`. A prompt containing `#nomemory` pauses saving for the rest of that chat (kept in memory here for a day; the Claude Code plugin also keeps a local flag), and bare acknowledgements ("ok", "thanks") are skipped. Saved turns go to the session `claude-code-<session_id>` / `cursor-<conversation_id>`, split into ≤8000-character messages, with obvious secrets masked. Hooks always answer 200 so a memory problem never blocks the user.

**Skills from Cursor.** Cursor can't be routed through Memory Proxy, so in saved Cursor chats the hooks build each round themselves: the prompt, every tool call with its result (each side cut to 2000 characters, secrets masked), and the replies. On `stop` the round goes to the panel's `skill/conversation/add`, the same endpoint the proxy uses. Core collects rounds per session and starts skill extraction once 10 tool calls or 40 KB have built up. Open rounds are held in this server's memory until `stop`, so run one replica (or pin a session to one). HTTP MCP tools are an exception: Cursor reports their result as redacted, so only their input reaches extraction.

The ready-made client setup is in [`plugins/agent-memory`](../plugins/agent-memory/README.md): a Claude Code plugin and a Cursor installer.

### Which agent's memory?

1. The tool call's own `agent_id` (plus `team_id` for an agent you don't own)
2. Otherwise the `X-Memory-Agent-Id` header (plus optional `X-Memory-Team-Id`) from your MCP config
3. Otherwise your only agent, if you own exactly one

If none of these settles it, the tool answers with the list of your agents to choose from.

## Headers

| Header | Required | Meaning |
|---|---|---|
| `X-Memory-User-Key` | no* | Your `sk-mem-…` key from the panel's API Key page. `Authorization: Bearer sk-mem-…` also works when connecting directly (not through WAIP, which removes `Authorization`). An explicit key always wins over the WAIP identity. |
| `X-WAIP-Identity` | no* | Set by the WAIP MCP proxy, never by clients (the proxy drops any client-sent copy). |
| `X-Memory-Agent-Id` | no | Default agent for every tool call |
| `X-Memory-Team-Id` | no | Team of that agent (only for an agent you don't own) |
| `X-Memory-Service-Id` | no | Memory instance ID; defaults to `MEMORY_SERVICE_ID` |

\* One of the two is needed for tool calls and hooks. The handshake and `tools/list` work without either.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` (or `MCP_HTTP_PORT`) | `8080` | Listen port; MCP endpoint is `/mcp`, health is `/healthz` |
| `MEMORY_HUB_URL` | `http://127.0.0.1:8125` | WeaverAI Memory Fabric panel base URL |
| `MEMORY_SERVICE_ID` | `default` | Default memory instance |
| `MEMORY_HUB_TIMEOUT_MS` | `15000` | Timeout per panel call |
| `MEMORY_IDENTITY_CACHE_MS` | `60000` | How long a user's agent list is cached |

## Run locally

Next to the local stack from `deploy/global-images` (panel on port 8125):

```bash
docker run -d --name wamf-memory-mcp -p 8097:8080 \
  -e MEMORY_HUB_URL=http://host.docker.internal:8125 \
  zot.platform.weaversoft.io/apps/agent-memory-mcp:<tag>
```

Or from source: `npm install && npm run dev` (with `MEMORY_HUB_URL` set).

### Connect Claude Code

```bash
claude mcp add --transport http agent-memory http://localhost:8097/mcp \
  --header "X-Memory-User-Key: <your sk-mem key>"
```

Add `--header "X-Memory-Agent-Id: <agent id>"` if you own more than one agent. Start `claude` normally (no `ANTHROPIC_BASE_URL`); run `/mcp` inside Claude Code to check the connection.

### Connect Cursor

In `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agent-memory": {
      "url": "http://localhost:8097/mcp",
      "headers": { "X-Memory-User-Key": "<your sk-mem key>" }
    }
  }
}
```

## On WAIP (MCP store)

Published as an `http` MCP store entry named `memory-mcp` (image only, port 8080). The store's publish form has no env field, so the hub URL is baked in at build time:

```bash
docker build \
  --build-arg MEMORY_HUB_URL=http://agent-memory-hub.apps.svc.cluster.local:8125 \
  -t zot.platform.weaversoft.io/apps/agent-memory-mcp:<commit>-waip MemoryMcp
```

Never name the store entry `agent-memory` (or anything else already used as a Helm release name). WAIP's chart install uninstalls same-name releases in other namespaces, so that name deletes the Agent Memory app itself.

Clients connect through the platform proxy, `https://weaverai-api.platform.weaversoft.io/api/mcp-proxy/memory-mcp/mcp`. The entry's **Connection** tab in the platform UI generates the Claude / Cursor / Codex command with a WAIP service token in `Authorization`. With a platform that sends `X-WAIP-Identity`, that's all: the token says who you are. On an older platform, add your memory key as an extra header: `X-Memory-User-Key: <your sk-mem key>`.

The hub needs `PANEL_AUTH_WAIP_JWKS_URL` (the platform's `/api/auth/jwks.json`, in-cluster) and SSO (OIDC) enabled; `PANEL_AUTH_WAIP_AUDIENCE` defaults to `mcp:memory-mcp`, which must match the store entry's name.

## Development

```bash
npm install
npm test          # MCP client ↔ server tests against a fake panel API
npm run typecheck
```

## Testing HTTP compatibility

Run `npm test` in MemoryMcp for the normal TCP suite. On Windows, if HTTP responses are being rewritten on loopback, compare the same tests over a local named pipe in PowerShell.

```powershell
$env:MCP_TEST_PIPE = '1'
try { npm test } finally { Remove-Item Env:MCP_TEST_PIPE }
```

The pipe mode exercises the MCP SDK, server, HTTP parser and version headers with synthetic identities. Hook tests still use TCP. A passing pipe run does not verify the desktop client, platform or network path.

## Claude Code with both Proxy and MCP

Choose one automatic recorder for each Claude deployment. The default standalone
MCP hooks still respect project saving preferences and the chat opt-out marker.

For a dedicated MCP instance serving **only Claude clients already recorded by
MemoryProxy**, set `MEMORY_CLAUDE_CAPTURE_OWNER=proxy` on the MCP service.
This disables Claude hook injection and automatic hook saving. Explicit MCP
tools and Cursor hooks remain available. Leave it unset on mixed or standalone
installations. Confirm Proxy capture, access controls and retention policy first.
MCP project preferences and #nomemory do not turn off separate Proxy capture.

Before enabling the option, test a synthetic prompt and reply in a disposable
environment. Confirm that the Proxy records the expected team, user, agent,
session and task, with no second Claude hook import. Remove the setting to
return to standalone hooks. This does not modify existing history.

For task changes on Proxy, enter `mem:session-reset` and reselect the agent
and task. Claude retains prior dialogue. Use a clean conversation when isolation
is needed. Use `mem:sync` after out-of-band task edits. In Chat Memory, select
a task and optionally enter a session ID to narrow L0 and L1. L2 and L3 remain
shared across tasks. Update Core before Panel and Proxy for session filtering
and retry-safe writes.
