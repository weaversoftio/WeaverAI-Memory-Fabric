# WeaverAI Platform release procedure

Use a clean checkout of the reviewed commit. Run these commands from the repository root on a Bash builder with Docker Buildx, rsync and Helm. Verify GitHub is signed in as the intended maintainer. The platform deployment is independent of the public GitHub release.

## Validate and build

Confirm the annotated tag points at the reviewed commit and the build tree is clean. Use a dedicated temporary parent directory for image contexts. The publisher recreates its context directories.

```bash
set -euo pipefail
export VERSION=0.2.3
test "$(git rev-parse HEAD)" = "$(git rev-parse "v$VERSION^{commit}")"
test -z "$(git status --porcelain)"
chart=deploy/waip/agent-memory/chart
helm lint "$chart"
helm template agent-memory "$chart" --namespace apps >/dev/null
export REGISTRY=zot.platform.weaversoft.io NAMESPACE=apps IMAGE_PREFIX=weaverai-memory-fabric-
export CTX_DIR="$(mktemp -d)/context"
DRY_RUN=1 bash deploy/dockerhub/publish.sh all
PUSH=0 bash deploy/dockerhub/publish.sh all
```

Check that the build account can access required packages. Use trusted registry certificates. Exercise all three images in staging before publishing. For a private registry upload, authenticate to the registry, verify that the tags are unused, then run:

```bash
docker login "$REGISTRY"
PUSH=1 ALSO_LATEST=0 bash deploy/dockerhub/publish.sh all
for component in core hub proxy; do
  docker buildx imagetools inspect "$REGISTRY/$NAMESPACE/weaverai-memory-fabric-$component:$VERSION"
done
```

Record the three digests. For a public source release, publish the reviewed commit to main through the repository's normal review process. Confirm the remote branch includes that exact commit before pushing the annotated tag. Use RELEASES/v0.2.3.md as the GitHub release description. Public container publication is separate.

## Upgrade and rollback

1. Open the existing Agent Memory installation on platform.weaversoft.io. Verify the target cluster, release name, namespace, current revision, gateway routes and registry access. The catalog defaults are agent-memory and apps. Do not create a second installation.
2. Back up both data volumes with application-consistent SQLite backups. Confirm the restore procedure and record the previous image digests. Keep secrets in the platform secret store.
3. Select the reviewed catalog revision and chart 0.2.3. Supply all three verified image references. Retain existing route, storage, SSO, model, timeout and access settings. Review the rendered diff before applying the upgrade.
4. Check readiness for Core, Hub and Proxy. Verify sign-in, team isolation, Wiki preview, a test skill import and an agent request. Use non-sensitive sample data.
5. On failure, revert to the recorded platform revision and previous images. Verify the same volumes are mounted and check health again. A chart rollback does not restore data. Never reset or delete the volumes as part of an upgrade.
