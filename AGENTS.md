# Working in this repo

One [Alchemy](https://alchemy.run) program in TypeScript and Effect 4 that will replace
[infra-as-script](https://git.lab.wsiwiec.com/voitech/infra-as-script): network, Proxmox machines, guests, the
setup inside them, platform services. Read [docs/plan.md](docs/plan.md) first: the design, what is decided, the
phases.

## Local only

Every stack here deploys to this computer: local Docker, Incus, fakes, `Alchemy.localState()`. The lab (router,
torus, kestrel, their guests) is reached only in the live phases, which the owner starts. infra-as-script's
`AGENTS.md` rules and "Lessons already paid for" apply here too; "rule N" means its rule N. Two lessons bite
local stacks directly: give test containers `dns_search: ["."]` (this computer's search domain is the lab's), and
point ACME at an address that answers nothing.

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

`vendor/` is gitignored; `bun run vendor` clones the three repos at the installed versions. Their instructions
for working inside them (`.agents/`, PR and release rules) are for those repos.

## Tooling

mise pins Bun and Node; Bun installs and runs everything. `bun run check` before every commit: format, lint,
typecheck, tests.

- Type checks run on tsrs (the Rust port of TypeScript 7), patched by `@effect/tsgo` with Effect's diagnostics;
  oxlint uses Alchemy's rule set, including `effecttsgo/*`. Installing re-patches (`prepare`).
- `@effect/tsgo` supports only certain oxlint and tsrs versions: upgrade the three together; the patch output
  lists the supported versions.
- `bun test` runs only `test/` (`bunfig.toml`): `vendor/` holds tests that deploy to real clouds.
- Stack tests use `Test.make` from `@alchemy.run/test/Bun`: deploy in `beforeAll`, destroy in `afterAll`
  (`test/smoke.test.ts`).

Commits follow Conventional Commits. Pull requests go to Forgejo (`fj`), repository `voitech/infra-as-effect`.
