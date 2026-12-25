# Working in this repo

One [Alchemy](https://alchemy.run) program in TypeScript and Effect 4 that will replace
[infra-as-script](https://git.lab.wsiwiec.com/voitech/infra-as-script): network, Proxmox machines, guests, the
setup inside them, platform services. Read [docs/plan.md](docs/plan.md) first: the design, what is decided, the
phases.

## Local only

Every stack here deploys to this computer: local Docker, a Proxmox VE in QEMU (the check stage), fakes, `Alchemy.localState()`. The lab (router,
torus, kestrel, their guests) is reached only in the live phases, which the owner starts. infra-as-script's
`AGENTS.md` rules and "Lessons already paid for" apply here too; "rule N" means its rule N. Two lessons bite
local stacks directly: give test containers `dns_search: ["."]` (this computer's search domain is the lab's), and
point ACME at an address that answers nothing.

## Layout

Alchemy's shape (`vendor/alchemy/website/src/content/docs/project-structure/file-layout.mdx`):

- `src/providers/<Name>/`: reusable providers, shaped like Alchemy's packages: one resource per file, a
  `Providers.ts` exporting `providers()`, a namespaced `index.ts`, typed errors in `Errors.ts`.
- `src/<Concern>/`: lab units, grouped by what changes together (`Proxy`, `Git`, `Backups`, `State`); `src/Target.ts` and the
  typed inventory `src/Inventory.ts` beside them.
- `src/lib/`: support code that is no provider (SSH transport, `Owner`, `Process`).
- `test/` mirrors `src/`; `test/fixtures/` builds test environments (dev guests, Proxmox VE in QEMU, OpenBao).

## Comments

Comment at Alchemy's level (`vendor/alchemy/packages/docker/src` is the model): a short JSDoc on exported types,
props and resources where the name doesn't say it all, and a one- or two-line inline comment for a why the code
can't show. Keep warnings that stop a real mistake, short. A design reason longer than that goes in
`docs/decisions.md`; history, infra-as-script's story and quirk numbers go in commits and docs.

## References

- **infra-as-script** (`~/Projects/infra-as-script`, read-only from here): what runs today and why
  (`docs/state.md`, `docs/decisions.md`); each `services/<name>/` is what a component must reproduce.
- **Effect**: read `vendor/effect/LLMS.md` before writing Effect code, then `vendor/effect/ai-docs/src` and the
  source. Effect 4 differs from Effect 3, which most training data shows; the vendored source wins over memory
  (`vendor/effect/MIGRATION.md`).
- **Alchemy**: `vendor/alchemy/AGENTS.md` sections "Concepts", "Reconciler doctrine", "Typed Error Doctrine" and
  "Provider Modes & Local Providers" before writing a provider or resource; `vendor/alchemy/packages/docker` and
  `hetzner` as worked providers; every docs page is listed at https://alchemy.run/llms.txt.
- **Distilled**: `vendor/distilled/packages/<name>`, the generated API clients (proxmox, unifi, docker, forgejo,
  technitium, tailscale, discord).

`images/traefik/plugins-local/` is upstream code (CrowdSec's Traefik bouncer), copied by
`scripts/vendor-traefik-plugin.sh` at the version `images/traefik/Dockerfile` pins: never edit it by hand.

`vendor/` is gitignored and exists only in the main checkout: from another worktree, read
`~/Projects/infra-as-effect/vendor/`. `bun run vendor` clones the three repos at the installed versions. Their instructions
for working inside them (`.agents/`, PR and release rules) are for those repos.

## Tooling

mise pins Bun, the only runtime: no Node. The package CLIs (alchemy, tsrs, oxlint, oxfmt) say `node` in their
shebangs; `bunfig.toml` (`[run] bun = true`) and `bun --bun` in install scripts run them on Bun. `bun run check`
before every PR and merge: format, lint, typecheck, tests. `bun run verify [names]` runs only the tests whose inputs
changed since they passed. Read [docs/verification.md](docs/verification.md) when a test fails, when one is flaky, and
before writing one.

While writing, run the one test file you work on. Everything more (several files, repeats, the full check, the faults, the
drill) goes through potluck (the `potluck` skill), never straight to `bun`: it runs one at a time on this computer
(docs/decisions.md), and tests the commits that wait merged together onto `origin/main`. Commit first, then in the
background, with exactly this command, as only commits that wait with the same one share a run:

```sh
cook potluck -- 'bun install --frozen-lockfile && bun run check'
cook potluck -- 'bun install --frozen-lockfile && bun run mutants'     # what a fault in test/mutants/ or its test changed
cook potluck -- 'bun install --frozen-lockfile && bun run lab:check'   # what test/Lab builds changed
```

- Type checks run on tsrs (the Rust port of TypeScript 7), patched by `@effect/tsgo` with Effect's diagnostics.
  Installing re-patches (`prepare`).
- Lint is strict: every rule of every Effect preset as an error, oxlint's correctness, suspicious and perf
  categories, and the type-aware TypeScript rules. Turning a rule off needs a reason in a comment next to it
  (`oxlint.config.ts`). Piped `bun run lint` output truncates at ~64 KiB under Bun (exit code stays 1); send
  long lint output to a file instead of a pipe.
- `@effect/tsgo` supports only certain oxlint and tsrs versions: upgrade the three together; the patch output
  lists the supported versions.
- `bun test` runs only `test/` (`bunfig.toml`): `vendor/` holds tests that deploy to real clouds.
- A guard for security or data gets a fault in `test/mutants/`, and `bun run mutants` shows its test catches it.
- The check stage (`test/fixtures/ProxmoxVe.ts`) needs `/dev/kvm` and Docker. The first run on a computer installs Proxmox
  VE into a Docker volume (minutes); later runs resume its snapshot in seconds. A changed `images/check-pve` installs
  again into a new volume, and a changed `images/check-pkg-mirror` starts a new shared Squid mirror container, network
  and cache volume (up to 2 GiB each). Building a new hash of any `iae-cache/*` image removes the hashes no run has used
  for 24 hours, with their volumes and mirrors, unless a container still uses them (`DockerImage.buildOnce`).
- Stack tests use `Test.make` from `@alchemy.run/test/Bun`: deploy in `beforeAll`, destroy in `afterAll`
  (`test/smoke.test.ts`).

Commits follow Conventional Commits. Pull requests go to Forgejo (`fj`), repository `voitech/infra-as-effect`.
