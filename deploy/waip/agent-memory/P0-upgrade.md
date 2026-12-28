# Knowledge Bridge stabilization

This change requires coordinated Proxy and Hub images. The historical 2.0.6 tags in the chart are insufficient. Do not use the new chart by itself to upgrade an old proxy.

## Prepare an offline release

1. From a clean, approved release commit, build Core, Proxy and the combined Panel/Knowledge Hub with the OCI label `org.opencontainers.image.revision` set to each source commit. Preserve the chart version and application version for that release in Chart.yaml. Use the complete release Git checkout for the following commands.
2. On a machine with Helm, Node, Git and the Proxy dependencies installed, run `node deploy/waip/agent-memory/verify-chart.mjs`. This renders install and upgrade profiles in memory. It cannot exercise Helm lookup against existing cluster Secrets.
3. Load the approved images into the local Docker engine with registry digests intact. Set IMAGE_CORE, IMAGE_PROXY and IMAGE_HUB to their local registry references. Set REVISION_CORE, REVISION_PROXY and REVISION_HUB to the independently approved 40-character commits.
4. Run `node deploy/waip/agent-memory/release-manifest.mjs` from the repository. Save stdout only on success. The JSON document doubles as a Helm values overlay. Apply it after other values so its digest pins win. Keep the previous release manifest for rollback. The offline proxy source check is a packaging check. Still run authenticated list and call smoke tests on the packaged stack before release.

## Configuration and upgrade

- WAIP supplies publicUrls.proxy through PROXY_HOSTNAME. Direct Helm installations must provide an HTTPS DNS origin. Verify the hostname resolves and terminates TLS from an external workstation. Only an explicitly internal development install should set externalClients=false and omit the URL.
- Set serviceId to the existing default tenant. Session-specific tenant IDs take precedence. Preserve the release name, namespace, storage and customer overrides. Inspect the effective chart values without logging credentials.
- Helm reuses the existing knowledge-service-key and creates knowledge-tools-key for the proxy. The Panel uses KNOWLEDGE_AUTH_TOKEN matching KNOWLEDGE_SERVICE_KEY. The proxy uses knowledge.toolsToken matching KNOWLEDGE_TOOLS_KEY. Keep knowledge.serviceToken for Core discovery. Configure the actual Core credential if its bearer gate is enabled.
- Standalone deployments must provision the two distinct keys and supply them to the corresponding services above. Add knowledge to injection.injectors, enable knowledge.enabled and configure the Core endpoint and internal Hub toolsEndpoint. Set WAMF_EXTERNAL_CLIENTS=true and injection.externalGatewayUrl for external access. A missing management key makes Hub API operations return 503. Health probes remain available.
- Verify all trusted internal API consumers send credentials before cutover. Keep Hub port 8424 private. Stage a matched release, drain old proxy traffic, then activate the new Hub and proxy together. Old recipes may require new sessions. Verify Core returns agent identity, status and paginated visible asset details.
- Test allocated Wiki and graph discovery and calls from Claude Code and Codex. Check denial after removing a test allocation, and verify tenant isolation using synthetic fixtures. Confirm Memory and Skills still work through the same gateway.

## Index policy and rollback

Sparse checkout excludes common secret filenames and generated paths on managed checkout and sync. The filename policy cannot detect secrets in arbitrary files. Git objects may retain tracked content. Keep repository storage private. Existing indexes, caches, backups and prior model output are not purged by this change. Restrict previously affected resources pending remediation.

If a component fails, stop Knowledge traffic and restore the previously verified compatible chart, image digests and configuration together. Keep the Hub internal and deny Knowledge traffic if the older release cannot enforce authorization. No database migration or resource re-registration is required for the bridge configuration change.
