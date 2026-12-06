# Decisions

What was decided and why. Newest first within each section. Change one only with the owner's agreement, and
record the new reason here.

## Access and secrets

- **Services take their secrets as environment variables** (2026-12-05, owner). Docker keeps a container's
  environment in its configuration on the guest (`config.v2.json`, root only), as for Traefik's and CrowdSec's
  keys. Accepted: root can read the process's environment anyway, and nothing this repo writes holds a secret.
- **The deploy runner takes jobs from any branch of its repository** (2026-12-05, owner; as infra-as-script's of
  2026-11-18). Forgejo can't limit a runner to a branch. OpenBao enforces the split: the deploy role allows only
  `refs/heads/main` from the deploy runner's address, so a job on another branch is refused (400) and one on the
  check runner too (403).

## Proxy

- **CrowdSec's bouncer runs in two modes** (phase 3). Public routes fail closed and LAN routes fail open, so an
  outage of CrowdSec doesn't lock the owner out. The plugin's stream mode keeps CrowdSec's health in one flag for the
  whole Traefik process (v1.8.2 `bouncer.go`), so it can't do both. Public routes use mode `none` (ask at every
  request, refuse when CrowdSec can't answer); LAN routes use `live` (let through when it can't, clean answers cached
  for `decisionCacheSeconds`). Only `none` never reads that shared cache, so a client let in on a LAN route is never
  let in on a public one from it. Drop when the plugin keeps stream state per middleware.
