---
paths:
  - "scripts/push-images.sh"
  - "apps/api/Dockerfile"
  - "apps/web/Dockerfile"
  - ".github/workflows/**"
  - "infrastructure/terraform/**"
---

# Container images and registries

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## Container images: GHCR is annotated, production is ECR
`scripts/push-images.sh` is the ONLY supported way to push the api/web images to
GHCR. Production does not use GHCR at all — `ecs.tf` pulls
`aws_ecr_repository.this["api"|"web"]` at `var.image_tag`, `deploy.yml` sets that
to the git SHA on an ARM runner, and the ECR repos are tag-IMMUTABLE. The script
hard-codes `ghcr.io` and refuses any registry matching `*ecr*`/`*amazonaws*`.
// GOTCHA: **a Dockerfile `LABEL` does NOT link a package to its repository.**
`LABEL org.opencontainers.image.source` is a config label on the CHILD image;
buildx pushes an OCI image INDEX and GHCR reads `source` from an ANNOTATION on
that index, never descending into the config. Both packages sat orphaned for as
long as they existed while `docker inspect` showed the label exactly as written
and every build, push and inspect exited zero. The fix is
`--annotation "index:org.opencontainers.image.source=…"`; **the `index:` prefix
IS the fix** — without it the annotation lands on the child manifest and nothing
links, still silently. The labels stay (they are what `docker inspect` reads) but
they are not the mechanism, and the comments that said they were are corrected.
// The script VERIFIES by re-reading the pushed index, because the entire defect
// was a push that succeeded and linked nothing. A clean exit is not evidence.
// Gate: `a-label-that-linked-nothing` — it DRIVES the script under `DRY_RUN`
// rather than parsing the bash, which is what the first draft did and why it
// matched nothing once the scopes moved into a loop.
