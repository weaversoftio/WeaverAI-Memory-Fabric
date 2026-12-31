# Connect your coding agent

Open **Usage guide → Connect agents** in Memory Fabric for copyable examples. Start with the client you already use. MCP gives that client access to your team’s memories while keeping your existing model and login.

| Client | Setup |
| --- | --- |
| [Cursor](cursor-memory-fabric.md) | Merge the Connection snippet into `~/.cursor/mcp.json`. |
| [Cline](cline-memory-fabric.md) | Use the internal OpenAI Compatible endpoint for air-gapped networks, or configure MCP tools. |
| [Claude Code](#claude-code) | Use the platform command to register an HTTP server. |
| [Codex CLI](#codex-cli) | Add the server to your user TOML configuration. |

## Claude Code

For proxy sessions, see [Switch tasks and resume work](task-continuity.md).

Open **memory-mcp → Connection → Claude Code** in WeaverAI Platform. Use the generated setup command in a private terminal where commands containing tokens will not be retained. Alternatively, merge the manual snippet under `mcpServers` in your private `~/.claude.json`. Start Claude Code, run `/mcp`, and select **memory-mcp** to check its status.

## Codex CLI

Open **memory-mcp → Connection → Codex CLI**. Copy the manual configuration into `~/.codex/config.toml`. Replace an existing section for the same server instead of defining it twice. Restart Codex and check `/mcp`. Use your own platform URL and bearer token in place of the examples.

```toml
[mcp_servers.memory-mcp]
url = "https://platform.example.com/api/mcp-proxy/memory-mcp/"

[mcp_servers.memory-mcp.http_headers]
Authorization = "Bearer YOUR_PLATFORM_TOKEN"
```

## Check your identity

Ask the client to run `memory_whoami` before writing anything. Check the agent and team. If you have several agents, add `X-Memory-Agent-Id` to your server headers. Never commit a token or paste it into chat. If your account is unlinked, sign in to Memory Fabric with WeaverAI and link it.

## Conversation saving

MCP lets your agent call tools. Automatic conversation capture is a separate opt-in feature. See the [Claude Code and Cursor hook setup](../plugins/agent-memory/README.md). Cline and Codex can explicitly call `memory_save_conversation` when you request it.

## Troubleshooting

For missing tools, verify that the server is enabled, inspect its output and retry in a fresh session. If discovery succeeds but calls fail, check identity and permissions. For HTTP framing errors, compare another device and ask your administrator to inspect local network software and the gateway. Keep a working bridge until both tool discovery and an identity call succeed directly.

For deployments without WeaverAI Platform, follow the [standalone server guide](../MemoryMcp/README.md). Standalone connections use a memory key instead of a platform token.
