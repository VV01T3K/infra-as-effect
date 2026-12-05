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
