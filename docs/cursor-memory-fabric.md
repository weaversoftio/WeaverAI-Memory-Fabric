# Connect Cursor to Memory Fabric

Use your WeaverAI account to give Cursor Agent access to your team's memories over HTTPS. You need access to an installed **memory-mcp** server and a Memory Fabric agent.

## Air-gapped environments

Native Cursor Agent depends on [Cursor’s backend](https://cursor.com/data-use) even when using a custom model API key. Memory Proxy and MCP cannot remove that dependency. For an isolated workstation, use [Cline in Visual Studio Code with the internal model proxy](cline-memory-fabric.md#air-gapped-setup-with-memory-proxy). The steps below cover connected Cursor deployments.

## Get your connection settings

1. Sign in to WeaverAI Platform. Open **memory-mcp** in the MCP catalog.
2. Select **Connection** and then **Cursor**.
3. Expand **Or edit ~/.cursor/mcp.json by hand** and copy the **Config snippet**. If it contains `<YOUR_WPAT>`, ask your administrator for permission to generate a service token.

The snippet contains a personal access token. Keep it out of chats, screenshots, shell history and source control.

## Add the server

Open `~/.cursor/mcp.json` on macOS or Linux, or `%USERPROFILE%\.cursor\mcp.json` on Windows. Create the file if needed. For an empty file, paste the entire snippet. Otherwise, add just the server entry inside the existing `mcpServers` object. Keep your other servers.

Here is an example. Use the URL and authorization value from your own snippet.

```json
{
  "mcpServers": {
    "memory-mcp": {
      "url": "https://platform.example.com/api/mcp-proxy/memory-mcp/",
      "headers": {
        "Authorization": "Bearer YOUR_PLATFORM_TOKEN"
      }
    }
  }
}
```

If you have multiple agents, add `X-Memory-Agent-Id` to `headers` with the ID of the agent you want to use. Keep the trailing slash in the URL.

## Verify access

1. Save the file. Open **Customize → MCPs** in Cursor and enable **memory-mcp**. Approve the connection if prompted.
2. Confirm that tools are enabled. Open a new Agent chat and ask “Use memory_whoami to show my active Memory Fabric agent and team.”
3. Check that the returned agent and team match your selection before saving anything. Connecting alone does not turn on conversation saving.

**Moving from a local bridge?** Disable the old entry while testing so only the direct server can answer. Remove the old command-based entry after verification. If the test fails, disable the direct entry and re-enable the bridge.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Connected with zero tools | Restart the server in Cursor and open a new chat. If the output shows `terminated` during `tools/list`, ask your platform administrator to compare another device and inspect local HTTP middleware, the proxy and ingress. If a bridge works, keep it until direct discovery and memory_whoami both succeed. |
| 401 or 403 | Check the bearer token and ask your administrator to verify your access to the installed server. |
| Wrong agent or team | Check `X-Memory-Agent-Id` and, if needed, set `X-Memory-Team-Id` to your team ID. |
