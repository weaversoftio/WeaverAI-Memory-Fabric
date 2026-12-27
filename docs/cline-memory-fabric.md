# Connect Cline to Memory Fabric

## Air-gapped setup with Memory Proxy

This setup sends Cline model requests to an internal OpenAI-compatible inference service through Memory Proxy. It requires no MCP connection or public model account.

1. In Memory Fabric, select your team and open **API Key → Client Access Endpoint**. Copy **Cline**. The URL looks like `https://memory-proxy.example.internal/cline/default/v1`. Use your instance ID in place of `default`.
2. In Visual Studio Code, open the Cline extension settings and select **OpenAI Compatible**. Paste the full address into **Base URL**. Keep the final `/v1` and omit `/chat/completions`.
3. For **API Key**, use your full Memory Fabric user key (`sk-mem-…`). The masked prefix and Key ID on the page cannot authenticate. If you did not keep the original, ask your administrator how to obtain a new key.
4. Set **Model ID** to the exact internal model ID provided by your administrator. Use Chat Completions. Apply the same provider to Plan and Act if configured separately.
5. Start a new task and ask for a short reply. A reply verifies model routing only. To check memory, use a harmless test phrase and confirm that the correct agent receives the turn in **Chat_Memory**.

**Administrator checklist.** Install Cline from your approved offline package. Deploy the updated panel and proxy, configure the internal model URL and server-side credentials under `upstream.agents.cline` or your instance routing policy, and trust the internal CA on client machines. Check that all model, embedding, memory and reporting services stay inside the network. Do not use a public fallback.

### Enable automatic recall and saving

Use a verified Memory Fabric key and allow Chat Memory for the selected agent. Configure the proxy with session initialization, injection and extraction enabled. Include `wamf-memory` in both `injection.injectors` and `extraction.extractors`. Enable `wamf.enabled` and the following options under `wamf.memory`: `enabled`, `inject`, `injectL2L3`, `recallL1` and `writeL0`. Configure the internal Memory Core endpoint and its service credentials.

Select an authorized agent using a saved default or the configured team and agent headers (normally `x-team-id` and `x-agent-id` with `sessionInit.headerAutoSelect.enabled`). For a user with one team and one agent, an administrator can enable `sessionInit.skipAssetConfirm` to link automatically. This setting also skips the asset confirmation prompt for other clients on this proxy. Only enable it where team policy permits.

Cline's OpenAI Compatible provider may omit a task ID. The proxy then creates a new session for each opening request and matches later turns using previous assistant replies or tool IDs. Matching is local to the proxy process and bounded to 10,000 entries for up to 24 hours. Use sticky routing when running multiple replicas. Restarting the proxy, compacting history or ambiguous replies may start a new session. For reliable continuity across replicas use a unique per-task `x-conversation-id` or `x-cline-task-id` if your client integration supplies one. Never set a constant conversation ID. The proxy reserves `x-task-id` for a Memory Fabric work item.

Verify saving in **Chat_Memory** with two turns in one task. To verify recall separately, use a harmless fact already present in the agent's profile and ask about it in a fresh task. Long-term memory extraction can lag behind conversation recording.

See [Cline’s provider guide](https://docs.cline.bot/provider-config/openai-compatible) for the client settings.

## Optional MCP connection

Use Cline’s MCP tools to search and save memories with your WeaverAI identity. Your team needs an installed **memory-mcp** server and a Memory Fabric agent.

### Configure Cline

1. In WeaverAI Platform, open **memory-mcp → Connection → Cline**. Expand the manual configuration section and copy the snippet. The generated token is private. Keep it out of chats, repositories and screenshots.
2. In the **IDE extension**, open **MCP Servers → Configure → Configure MCP Servers**. For the **CLI**, open `~/.cline/data/settings/cline_mcp_settings.json` or the path set by `CLINE_MCP_SETTINGS_PATH`.
3. Merge the server into the existing `mcpServers` object. Use your actual platform URL and token. Keep `streamableHttp` exactly as shown.

```json
{
  "mcpServers": {
    "memory-mcp": {
      "type": "streamableHttp",
      "url": "https://platform.example.com/api/mcp-proxy/memory-mcp/",
      "headers": {
        "Authorization": "Bearer YOUR_PLATFORM_TOKEN"
      }
    }
  }
}
```

If you have multiple agents, add `X-Memory-Agent-Id` under `headers` with the desired agent ID. Use `X-Memory-Team-Id` to select the team when needed.

### Verify the connection

Save and reload Cline. Enable the server and start a new task. Ask “Run memory_whoami and show my team and agent.” Approve the read and check the result. Try “Use memory_search to find our release process.” Keep write and delete approvals enabled. MCP access alone does not save entire conversations automatically.

If no tools appear, confirm the transport and settings file. For a 401 or 403, verify token access. For `HPE_INVALID_CHUNK_SIZE` or `terminated`, ask an administrator to compare the connection on another device and inspect HTTP handling along the path. Share only redacted errors.

See [Cline’s MCP guide](https://docs.cline.bot/mcp/mcp-overview) for client-specific settings.
