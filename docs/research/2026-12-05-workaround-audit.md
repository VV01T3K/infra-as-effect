# Workaround audit

Read-only audit of infra-as-effect at `main` cd2266a, 2026-12-05. Step 1 of a cleanup: step 2 restructures the code to
Alchemy's layout, step 3 cuts comments down. Checked against the pinned versions: alchemy and `@alchemy.run/*`
2.0.0-beta.88 (tag `v2.0.0-beta.88` cloned for this audit: `vendor/alchemy` is an untagged `main`, and the main
checkout's `node_modules` still holds beta.87), Distilled 1.0.0-rc.23, Effect 4.2.0, Bun 1.4.5, Docker CLI 29.10.1,
OpenBao v2.7.3, Technitium 15.6.2, the CrowdSec Traefik plugin v1.8.2, pve-container 6.1.29 (HEAD 44a1c93).

## Summary

1. No item is a stupid workaround in the sense of hiding a bug; most bends are real outside limits, documented in place.
2. The biggest self-made problem: test environments are made with raw `docker` calls outside Alchemy, so killed runs leave things that `src/Owner.ts` (205 lines) sweeps, from five places, one of them a provider.
3. Seven copies of a `docker` helper, four of `eventually`, three of `hex`; the dev stage and the Proxmox local node both start dev-guest containers their own way.
4. Test-only fault injection lives in src: `LocalNodeOptions.denied` (Proxmox) and `Fake.deny` (UniFi).
5. Forgejo waits for Forgejo (up to 3 min, plus two requests) on every resource call, besides `Forgejo.Instance`, which exists to wait once.
6. Upstream already does things we hand-roll: `DeployRetry.policy` for Distilled retries (UniFi turns retries off, Forgejo uses the 2-retry default), `Schedule` for Technitium's polling loop, `alchemy drift` for the hand-added WAF rules, and `Tunnel.Configuration` (which has `read`) for tunnel ingress.
7. Real limits, confirmed in source or by running: tsrs and oxlint under Bun (no `setBlocking`; oxlint's own output is also cut at 64 KiB when piped, unfixed), Docker's SSH helper, no cross-engine image copy in Alchemy, the plugin's process-wide health flag and stream ticker, OpenBao's `/32` and role-write semantics, UniFi's missing fixed-IP call, no health wait in `Docker.Container`, the S4/S13 engine gaps.
8. The Technitium NOTIFY race: reproduced and explained on 2026-12-06 as a Technitium bug; the cluster test waits it out, the provider can't; see R8.
9. Nothing to delete outright. Kept as correct use: Proxmox `revert`, `src/Process.ts`, the `LxcRestart` step, the Proxmox local node, the restic and Samba host-side marks, Host.Service on OpenRC (scope, not a workaround).
10. Structure: `alchemy.run.ts` is a smoke stack, not the composition root; `src/Stages` are test fixtures, not Alchemy stages; providers export `providers` as a value and pass credentials four different ways.

Verdicts: **ROOT-FIX** (cause in our code), **USE-UPSTREAM** (Alchemy, Effect or Distilled has it), **REAL-LIMIT**
(outside limit; drop condition given), **DELETE** (none found), and **KEEP** for what was checked and is not a
workaround (outside the four requested verdicts, listed so step 2 doesn't re-examine it). Sorted by verdict, then size.

## ROOT-FIX

### F1. Test-only fault injection in src (S)

- **Where:** `src/Proxmox/Local.ts:31-44` (`LocalNodeOptions.denied`), `:219-234` (`checkAccess`); `src/UniFi/Fake.ts:79,131,255-261` (`deny`/`allow`).
- **Works around:** tests needing a refused call, by building the refusal into the local providers that `alchemy dev` runs.
- **Evidence:** only tests set `denied` (`test/Proxmox/Lxc.dev.test.ts:25-31`) or call `deny`/`allow` (`test/UniFi/scenarios.ts:419-442`); nothing in src does. The UniFi scenarios run twice: through the local provider and through the HTTPS stub the live client is tested against (`test/UniFi/Live.test.ts:22,53`; `test/UniFi/Stub.ts:380,485-487` turns the fake's refusal into a 403).
- **Fix:** Proxmox: in the test, wrap the `ProxmoxNode` service in a layer that fails chosen calls. UniFi: a `Router` wrapper alone covers only the local path, so put the refusal in a test-owned fake that both paths use (or have the stub answer 403 itself), keeping coverage of the live client's 403 handling. Remove both knobs from src.

### F2. Forgejo waits for Forgejo on every resource call (S)

- **Where:** `src/Forgejo/Client.ts:68-69,132-168` (`session` polls `/api/healthz` every second for up to 3 min, then reads the login); called by every resource (`User`, `Repository`, `Collaborator`, `AccessToken`, `Runner`, `Instance`: 3-4 calls each).
- **Works around:** a Forgejo container that has just started; `Forgejo.Instance` (`src/Forgejo/Instance.ts:1-2,27-30`) already exists to wait once.
- **Evidence:** each plan and apply opens a new session per resource: a health request and a `user` request before the real one; a Forgejo that went down mid-deploy hangs each resource for 3 min instead of failing.
- **Fix:** the dependent resources take readiness from `Instance` (also after the container is replaced) and fail fast; plan-time reads and deletes don't wait. Today they get a connection that depends only on the container (`src/Components/Forgejo.ts:300-319`), and `Instance` itself opens a session from `read`, `diff` and `reconcile` (`src/Forgejo/Instance.ts:68-83`), so the wait belongs in its `reconcile` only. If the admin check is cached, key it by the whole connection (URL, user, password, CA) and scope it to one deploy: a cache by URL alone would reuse one login for another.

### F3. Duplicated container fixtures and helpers (M)

- **Where:** `const docker = …Process.run("docker", …)` in `src/Stages/Dev.ts:49`, `src/Stages/Check.ts:76`, `src/Stages/OpenBao.ts:64`, `src/Proxmox/Local.ts:213`, `test/Technitium/nodes.ts:44`, `test/Components/Forgejo.test.ts:81`, `test/Components/Backups.test.ts:68`; `eventually` in `src/Stages/Dev.ts:53`, `test/Technitium/Cluster.test.ts:119`, `test/Components/Proxy.test.ts:234`, `test/Components/Forgejo.test.ts:345`; `hex` in `src/Stages/Dev.ts:58`, `src/Stages/OpenBao.ts:62`, `test/Technitium/nodes.ts:49`. Dev guests are started twice: `src/Stages/Dev.ts:119-215` and `src/Proxmox/Local.ts:217,400-430` (same image, same `--privileged` and `/var/lib/docker` volume).
- **Works around:** nothing; each fixture grew its own copy.
- **Fix:** one fixture module for "start a labelled container on an internal network, wait until it answers" (see F4 for whether these should be Alchemy resources at all), one `eventually`. Consider building the dev stage on `Proxmox.Lxc` in local mode, which already makes dev guests, instead of a second guest maker.

### F4. The stale-resource sweep (`src/Owner.ts`) (L, with an S first step)

- **Where:** `src/Owner.ts:1-205`; called from `src/Stages/Dev.ts:135`, `src/Stages/OpenBao.ts:87`, `src/Stages/Check.ts:179`, `test/Technitium/nodes.ts:102` and `src/Proxmox/Local.ts:207` (the local Proxmox provider's layer). "Removal already in progress": `src/Owner.ts:94-123` polls every 200 ms for up to 2 min. The SSH part: `src/Owner.ts:146-171` ends ControlMaster connections left by `ControlPersist: "yes"` (`src/Ssh/SshClient.ts:165`).
- **Works around:** test environments made with raw `docker` calls outside Alchemy's state, so a killed run (Ctrl-C ends `bun test` without finalizers) leaves containers, networks, temp directories and SSH masters nothing knows about.
- **Evidence:** the "in progress" case is self-made: every stage, and the provider layer, sweeps, and `bun test --parallel` runs files in parallel, so two sweeps race on one dead container (the comment at `:94-97` says so). Alchemy's own answer to killed test runs is durable state: alchemy-test's scratch stacks keep rows under `.alchemy/state/{file}-{test}/{stage}` so "the NEXT run's leading `stack.destroy()` … picks up and drains" (`@alchemy.run/test` `Core.ts:739-756`), with a per-worktree stage (`WorktreeStage.ts`). The Bun adapter we use falls back to in-memory state (`Core.ts:800-812`), so it would need the alchemy-test runner or an explicit `state`/`stage`. The machine-id label is not a stray special case: CI jobs in containers sharing one Docker daemon see each other's containers but not each other's pids.
- **Fix, S:** take the sweep out of `src/Proxmox/Local.ts` (a provider should not clean the computer). Don't move it only into `bun run test`: `bun test` is run directly (`AGENTS.md:49`), `scripts/check-stress.ts` is its own entry point, and `test/Stages/Dev.test.ts:186-236` expects the next stage to recover after a killed run. So each fixture entry point keeps one recovery step, serialized across concurrent runs (a lock), which removes the race behind the "in progress" polling. Treating "already in progress" as done would hide a deletion that hasn't finished. An idle `ControlPersist` (for example `10m`) is a mitigation for masters of killed runs, not the fix; keep cleanup for live masters.
- **Fix, L:** give each fixture durable, isolated ownership: Alchemy `Docker.Container`/`Docker.Network` resources in per-worktree state, with an explicit recovery run, so a rerun destroys what a killed run left. Two gaps to close: the local Proxmox provider makes its guests outside any fixture (`src/Proxmox/Local.ts:401-427`), and beta.88's `Docker.Container` removes with `docker container rm -f` without `-v` (`docker/src/Container.ts:769-773`, `Docker.ts:1002`), so anonymous volumes the dev guests use (`src/Stages/Dev.ts:164-172`) must become managed `Docker.Volume`s. `Owner.ts` then shrinks to temp directories.

## USE-UPSTREAM

### U1. Distilled retry policy (S)

- **Where:** `src/UniFi/Live.ts:498-500` (`Unifi.Retry.none`); `src/Forgejo/Providers.ts:19-33` installs no policy (so `@distilled.cloud/core/retry` `defaultOptions`: 2 retries, `retry.ts:343-355`).
- **Works around:** a refused certificate pin being retried as a transport failure (the comment's reason), by turning every retry off, so one 5xx or dropped connection from the router fails the deploy.
- **Evidence:** `alchemy/DeployRetry.ts:1-23,106` is the policy Alchemy's packages install on each Distilled SDK (`turso/src/Providers.ts:63`, `stripe/src/Providers.ts:291`, `planetscale/src/Providers.ts:66`): transient errors only, 8 retries, server hints. Distilled's `@distilled.cloud/proxmox` and `technitium` rc.23 have no retry service at all.
- **API:** `Layer.succeed(Forgejo.Retry, DeployRetry.policy)` in Forgejo's providers; for UniFi a factory that wraps `DeployRetry.policy` with `while: (e) => DeployRetry.isTransient(e) && !isCertificateFailure(e.reason.cause)`. The TLS failure sits in `HttpClientError.reason.cause` (Effect `http/FetchHttpClient.ts:144-149`), as `routerError` already unwraps it (`src/UniFi/Live.ts:63-66`); `isCertificateFailure` checks only a top-level `code` (`src/UniFi/Pin.ts:69-77`), so without the unwrap pin failures would be retried as transient (`DeployRetry.ts:77-81`). Check that replaying a create such as `src/UniFi/Live.ts:566` after a dropped connection is safe before turning retries on for it.

### U2. Technitium's hand-rolled polling loop (S)

- **Where:** `src/Technitium/Cluster.ts:137-138,409-446` (`observeWhenReady`: deadline from `Clock`, recursion, `Effect.sleep(2_000)`); the timeout knob `:126-135`, set only by `test/Technitium/Cluster.test.ts:40`.
- **Works around:** a node that is starting, which is real (see R6); the loop itself is the hand-rolled part.
- **API:** `Effect.repeat(attempt, { schedule: Schedule.spaced("2 seconds").pipe(Schedule.upTo({ duration: readyTimeout })), until: (a) => waitingFor(a).length === 0 })`, as `src/Stages/Dev.ts:53-56` and `src/Forgejo/Client.ts:165-167` already do.

### U3. Hand-added WAF rules "plan nothing" (S)

- **Where:** `src/Components/Edge.ts:63-68` (comment: Ruleset compares declared rules with the last deploy, a rule added by hand stays; "copy the zone's rules here first").
- **Works around:** drift a plan can't see.
- **Evidence:** Alchemy beta.88 has `alchemy drift` (`alchemy/src/Cli/commands/drift.ts`, `Drift.ts:40-80`): it compares each resource's `read` with its persisted attributes and reports `drifted`, or repairs with `--repair`. `Ruleset.read` returns the zone's live rules (`cloudflare/src/Ruleset/Ruleset.ts:189-200`). Not run here (needs a run against `test/Cloudflare/Fake.ts`).
- **API:** `alchemy drift` (dry run) as a CI check before deploys; `alchemy drift --repair` to put the declared rules back. Tunnel ingress: U4.

### U4. Cloudflare tunnel ingress without drift (M)

- **Where:** `src/Components/Edge.ts:96-112,136-140` (ingress as a `Tunnel` prop).
- **Works around:** nothing in our code; ingress edited in the dashboard persists until the tunnel's props next change, because `Tunnel`'s `diff` ignores ingress and its `read` returns no configuration (beta.88 `cloudflare/src/Tunnel/Tunnel.ts:238-260,394-425`).
- **Evidence:** beta.88 `cloudflare/src/Tunnel/Configuration.ts:349-358` has a `read` that returns the live configuration's `version`, and its `reconcile` (`:298-333`) compares the document and puts it back; `alchemy drift` compares observed with persisted attributes (`alchemy/src/Drift.ts:282`), so a dashboard edit (which bumps the version) shows as drift. A plain plan still won't see it: `Configuration.diff` (`:287-296`) checks only the tunnel id.
- **API:** declare `Tunnel.Configuration` and remove ingress from `Tunnel` in the same change, so one resource owns the document (`Tunnel.ts:320-324` and `Configuration.ts:305-324` both write it; infra-as-script's AGENTS.md rule 2, through `AGENTS.md:10-14`). Keep the 404 catch-all with `catchAllService`. Then `alchemy drift` (U3) covers it.

## REAL-LIMIT

### R1. `scripts/tsrs-lint.sh` and the non-blocking pipe (S)

- **Where:** `scripts/tsrs-lint.sh:1-8`, `package.json:10`.
- **Works around:** tsrs's launcher (`node_modules/tsrs/lib/tsrs.js:4-7`) and oxlint's CLI (`node_modules/oxlint/dist/cli.js:83`) both restore blocking stdio with `process.stdout._handle?.setBlocking?.(true)`, which Bun lacks; `[run] bun = true` runs both on Bun.
- **Evidence (run here):** Bun 1.4.5: `typeof process.stdout._handle?.setBlocking` is `undefined`; `process.execve` exists (the script's comment says Bun has neither: half wrong). After Bun writes to a pipe, the pipe is `O_NONBLOCK` (checked with `fcntl` in a child). With 2,500 floating promises in one file: through the wrapper, all 2,500 diagnostics arrive (749 KB); through the stock launcher, oxlint fails with "Failed to parse tsgolint diagnostic payload: control character". Separately, `bun run lint … | cat` cuts oxlint's own output at 65,686 bytes (219 of 2,500 diagnostics; exit code stays 1): the open item from phase 1, same cause, not fixed by the wrapper.
- **Drop when:** Bun implements `setBlocking` (or stops leaving stdio non-blocking) or tsrs/oxlint stop relying on it; rerun the 2,500-diagnostic test, piped. Until then, CI should send lint output to a file, not a pipe.
- **Dropped (2026-12-13):** tsrs 7.1.0-rc.3 retries stdout writes on `EAGAIN`. Through the stock launcher under `bun run lint`, all 2,500 diagnostics arrive (1.17 MB, to a file); piped, oxlint's own output is still cut at 65,677 bytes, as before.

### R2. The `ssh` wrapper first on `PATH` for Docker (S)

- **Where:** `src/Docker/Providers.ts:235-259`.
- **Works around:** the Docker CLI's SSH contexts running `ssh` from `PATH` with no way to pass `-F`.
- **Evidence:** docker/cli v29.10.1 `cli/context/docker/load.go:90` calls `connhelper.GetConnectionHelper(ep.Host)`, which passes no SSH flags and reads no environment variable (`cli/connhelper/connhelper.go:42-66`).
- **Drop when:** Docker contexts take SSH options, or Docker is reached another way (a forwarded socket over the `SshClient`).

### R3. CrowdSec's bouncer in two modes (S)

- **Where:** `src/Components/Traefik.ts:9-14,111-135`.
- **Works around:** the plugin keeping CrowdSec's health in one process-wide variable in stream mode, so public routes can't fail closed while LAN routes fail open.
- **Evidence:** plugin v1.8.2 `bouncer.go:75-80` (`var isCrowdsecStreamHealthy`, `updateFailure`, `streamTicker` at package level) and `:417-421,612-620`; `:324-338` starts one process-wide stream ticker bound to the first stream bouncer.
- **Drop when:** the plugin keeps stream state (health and ticker) per middleware instance, or applies each middleware's outage policy to the shared state.

### R4. OpenBao's write semantics: `/32`, kept fields, empty allowlist (S)

- **Where:** `src/OpenBao/Role.ts:1-4,38-60`; `src/OpenBao/Ssh.ts:131-135,187`.
- **Works around:** three OpenBao behaviours. It stores `token_bound_cidrs` as socket addresses, which it prints without `/32` or `/128`, so a read never equals what was written. A role write keeps fields the write leaves out, so every write sends every field (`tokenFields`, a prop left out as OpenBao's default). An empty `allowed_critical_options` allows any option, so an empty list is written as the name `none`, which no sshd knows.
- **Evidence:** OpenBao v2.7.3 `sdk/helper/tokenutil/tokenutil.go:23` (`TokenBoundCIDRs []*sockaddr.SockAddrMarshaler`). `secret_id_bound_cidrs` is a plain `[]string` (`internal/builtin/credential/approle/path_role.go:67`), so `src/OpenBao/AppRole.ts:105` rightly leaves it alone. The other two are recorded in `docs/plan.md:69-72` as real limits carried over from infra-as-script's audit.
- **Drop when:** never for `/32` (OpenBao's storage form). The other two go when OpenBao resets omitted fields on write and treats an empty allowlist as none. All small and correct.

### R5. `State/Bucket.ts` copies Alchemy's S3 objects adapter (S)

- **Where:** `src/State/Bucket.ts:56-170`.
- **Works around:** Alchemy's S3 adapter being private: `aws/src/StateStore/State.ts:321` (`const s3Objects`, not exported), and the AWS store needing KMS, STS and bucket settings R2 lacks (`docs/plan.md`, State).
- **Evidence:** the copy matches upstream line for line, with two exceptions. `delete` here catches DeleteObject's 412: `BucketObjects.delete`'s contract (`alchemy/src/State/BucketState.ts:97-101`) says a delete at another version succeeds, and upstream's AWS adapter doesn't catch it. `deleteMany` here fails on the per-key `Errors` of a successful DeleteObjects answer (`src/State/Bucket.ts:150-175`); upstream discards the answer (`aws/src/StateStore/State.ts:408-420`). Both are upstream bugs worth reporting.
- **Drop when:** Alchemy exports a generic S3 `BucketObjects` (or an R2 store) that keeps both behaviours.

### R6. Readiness waits after a container starts (S)

- **Where:** `src/Forgejo/Client.ts:132-168`, `src/Technitium/Cluster.ts:409-446`, `src/Stages/OpenBao.ts:167-169`, `src/Stages/Dev.ts:53-56,184-186`.
- **Works around:** `Docker.Container` returning once the container started, not once it answers.
- **Evidence:** beta.88 `docker/src/Container.ts:955-980` starts and returns; `healthcheck` is only passed to `docker run` (`:1111-1121`), nothing waits for `State.Health.Status`.
- **Drop when:** `Docker.Container` can wait for healthy; then waits move into each component's healthcheck. Until then, one shared wait helper (F3), on `Schedule` (U2). The Technitium wait also covers live nodes that reboot, so it stays in some form.

### R7. Forgejo's admin logs in with basic auth over Distilled (S)

- **Where:** `src/Forgejo/Client.ts:84-99`.
- **Works around:** `@distilled.cloud/forgejo` rc.23 sending only `Authorization: token …` (`credentials.ts:4-5`), with an empty token passed to satisfy it.
- **Drop when:** Distilled takes basic auth, or the deploy logs in with a token (needs a bootstrap token first).

### R8. The Technitium NOTIFY race (M, REAL-LIMIT since 2026-12-06)

- **Where:** nowhere in our code. The cluster test's rebuilt-node step (`test/providers/Technitium/Cluster.test.ts`) failed in about half of full `bun run test` runs; it now waits 10 s before replacing the old node.
- **Cause (verified 2026-12-06, [2026-12-06-technitium-lost-notify.md](2026-12-06-technitium-lost-notify.md)):** Technitium 15.6.2 resends an unanswered NOTIFY with the SOA from when it first sent it, and skips any other NOTIFY of that zone to the same host while one is in flight (`ApexZone.cs:397-414`). A NOTIFY that goes to a node while the node is being replaced at the same address blocks the NOTIFY for later writes; its resend reaches the new node with an old serial, and the node stays stale until the SOA refresh (900 s) with `syncFailed: false`. A write right after a join replicates fine; the audit's first suspect was wrong.
- **Evidence:** Technitium's logs from two failing test runs, both nodes' serials from two more, and a two-container shell reproduction with no provider involved (in the note).
- **Handling (owner's choice, 2026-12-06):** the provider can't see or cancel a NOTIFY in flight. The cluster test waits 10 s before it replaces the old node; after a real replacement or restart, check the node's zone serials against the primary's or resync its zones once. **Drop the wait when:** the note's reproduction script converges on a pinned Technitium in a run whose log shows the triggering interleaving.

### R9. Docker `LoadedImage` instead of Alchemy's image resources (M)

- **Where:** `src/Docker/LoadedImage.ts:1-218`, used by `src/Components/Target.ts:28-43`.
- **Works around:** guests with no registry ("No guest pulls from a registry", `docs/plan.md`, Components).
- **Evidence:** beta.88 `@alchemy.run/docker` has `Image` (builds in a given context), `RemoteImage` (pulls into a context, optionally pushes to a registry) and `ImageArchive` helpers (`buildImageArchive`, `loadImageArchiveScript`, used by `hetzner/src/Service.ts` and `aws/src/EC2/hosted.ts` for cloud-init), but no resource that copies an image from one engine into another. Building on the guest (`Docker.Image` with `context: guest`) would pull the base images there.
- **Drop when:** Alchemy ships a cross-engine copy resource (worth contributing: ours is one), or guests may pull.

### R10. UniFi on both the Integration and the classic API (M)

- **Where:** `src/UniFi/Live.ts:1-3,371-790`.
- **Works around:** the Integration API having no call that sets a client's fixed address.
- **Evidence:** `@distilled.cloud/unifi` rc.23 `services/network.ts:2519-2528`: the only client action is guest authorisation; no fixed-IP or DHCP reservation endpoint anywhere in the service.
- **Drop when:** the Integration API gets client reservations.

### R11. The S4/S13 adoption gaps in Alchemy's engine (M, upstream)

- **Where:** `src/Proxmox/Lxc.ts:336-347` guards the update path only: on create the engine passes `olds: undefined` (beta.88 `Apply.ts:994-1004`), so it does nothing for either gap below. `src/Technitium/Cluster.ts:621-628` has its own S4 guard (a cluster that appeared after the plan fails with `OwnedBySomeoneElse`). Other providers: not inventoried.
- **Works around:** S4: a guest that appears between plan and apply of a create is taken over without `--adopt`. S13: after a failed destroy, a guest that took the vmid is treated as ours.
- **Evidence:** beta.88 `alchemy/src/Plan.ts:1876-1888`: `deferredAdoption` (the apply-time ownership check, `Apply.ts:200-207`) is set only for replacements, creates with unresolved props, and interrupted creates without attributes, so a resolved create of a provider with `read` is not rechecked at apply (S4). `Plan.ts:2187-2197`: a `deleting` row becomes a create that keeps its old attributes, so adoption isn't checked (S13). The `observe` hook (`Provider.ts:333-356`) answers precreate cycles, and for providers without `read` also the resolved admission check (`Provider.ts:350-351`, `Apply.ts:226-250`); neither path covers the two creates above.
- **Fix in step 2:** list each provider's protection against both gaps; an apply-time check of the observed identity before either create claims it is the target.
- **Drop when:** the engine rechecks ownership at apply for every create and for recovered `deleting` rows.

### R12. The check stage's QEMU-in-Docker image (M)

- **Where:** `src/Stages/Check.ts:1-265`, `images/check-pve/`.
- **Works around:** Proxmox VE needing its own kernel (a VM), under the owner's rule that nothing is installed on the laptop (`docs/plan.md`, Stages, "no system QEMU").
- **Evidence:** the in-image polls (`images/check-pve/check-pve:104-111,160-196`) are bounded waits during the one-time install; resume watches QMP's `MIGRATION` event (`:243-255`), not a timer.
- **Drop when:** CI or the owner allows a system QEMU, or Proxmox ships something lighter. The public DNS flags (`Check.ts:71-72`) are the search-domain lesson, not a workaround.

## DELETE

None found: nothing is dead or obsolete at cd2266a. The nearest candidates are parts of F4 (the in-progress polling, the `ssh -O exit` loop), which go only with that fix.

## KEEP (checked, not a workaround)

- **K1. Proxmox `revert`** (`src/Proxmox/Lxc.ts:372-394`, `Live.ts:163-173`, `Local.ts:431-449`): Proxmox's own `revert` parameter, used as intended. pve-container `Config.pm` `queue_pct_config_changes` queues a delete of a key that only has a pending value; pve-guest-common 6.0.15 `AbstractConfig.pm` `cleanup_pending` then drops that delete (the key isn't in the running config) but keeps the pending value, so only `revert` clears it, as the comment at `Lxc.ts:376-377` says. (Setting a key back to its running value would also clear, since `cleanup_pending` drops a pending value equal to the current one; `revert` is equivalent there.)
- **K2. `src/Process.ts`**: Effect 4.2's `ChildProcessSpawner` has `string`, `lines`, `exitCode` (`process/ChildProcessSpawner.ts:253-283`), none of which returns exit code, stdout and stderr together; Alchemy's `CommandExecutor.run` takes a shell string and a plan session. 70 lines, justified.
- **K3. `LxcRestart` as its own resource** (`src/Proxmox/Lxc.ts:79-108,428-490`): an `Action` reruns on an input hash; the restart must follow observed pending changes, which needs a `diff`.
- **K4. The dev stage's fake guests (Proxmox local node)** (`src/Proxmox/Local.ts`): `ProviderLayer.dual` with a plain local provider, as `local-provider.mdx` ("Not everything is a process") describes; apart from F1 and F3.
- **K5. Host.Service supporting only OpenRC** (`src/Host/Service.ts:52-56,125-135`): every guest is Alpine; an unknown init fails with `UnsupportedHost`. A gap for the Debian machines (Proxmox nodes, PDM), not a workaround.
- **K6. `src/State/Migrate.ts`**: implements Alchemy's `StateService.migrate` hook (`alchemy/src/State/State.ts:157-180`), which `alchemy state migrate` calls; it writes the bucket store's `__lease__.json` layout, an internal format to recheck on Alchemy upgrades. `syncState` (`State/Sync.ts`) mirrors whole stores and doesn't lock.
- **K7. UniFi's fake** (`src/UniFi/Fake.ts`, `Local.ts`, `test/UniFi/Stub.ts`): one in-memory router behind both the local provider and the HTTPS stub the live client is tested against; no duplication (apart from F1).
- **K8. Ordering through `host` outputs** (`src/Components/Target.ts:47-50`, `Restic.ts:518-523,558-561`, `Samba.ts:204-220`): Alchemy beta.88 has no resource-level `dependsOn` (`alchemy/src/Dependencies.ts` is a phantom type; `Provider.ts:224` `dependsOn` is for `nuke` only), so threading an output is the only way.
- **K9. Vendored CrowdSec plugin** (`images/traefik/plugins-local`, `scripts/vendor-traefik-plugin.sh`): Traefik downloads catalog plugins at start; guests have no way out.
- **K10. Restic's and Samba's host-side marks** (`src/Components/Restic.ts:541-573`, `src/Components/Samba.ts:190-210`): a first draft called restic's a USE-UPSTREAM for `Action`. It isn't one: an `Action` has no `read` (`alchemy/src/Action.ts:15-22`), so a rebuilt target with the same revisions would not run `init` again, while the mark on the host goes with the host and the `check` reruns it. The restic command also runs `init` only on `cat config`'s exit 10 ("no repository"), not on bad credentials or transport failures. Samba's mark also checks that the account exists and has an `undo` (`:208-210`). Both keep the job on the host, where the state is.

## Structure

How the layout differs from Alchemy's (`project-structure/file-layout.mdx`, `custom-provider.mdx`, `packages/docker`,
`packages/cloudflare`), without rewriting anything:

- **Providers versus lab components.** Providers sit at `src/<Provider>/` (Proxmox, Host, Docker, UniFi, Technitium, Forgejo, OpenBao, Cloudflare) next to non-providers (`src/Ssh`, `src/State`, `src/Stages`, `src/Owner.ts`, `src/Process.ts`, `src/Inventory.ts`); components in `src/Components/`. `docs/plan.md` ("Design") still says `providers/*` and `stack/alchemy.run.ts`; the code never had them. Alchemy's guide puts units in `src/` by concern and providers in their own package (`src/stripe/` in the guide, `packages/<name>` upstream). A clear split would be `src/providers/<Name>` (or `packages/`) for reusable providers and `src/<Concern>.ts` for lab units, with `Ssh`, `State` and the inventory as support code.
- **`alchemy.run.ts` as the composition root.** Today it deploys one Docker network (`alchemy.run.ts:1-16`). The lab is composed only inside tests (`test/Components/*.test.ts`). Alchemy's root has four jobs: name the stack, merge providers, pick the state store, wire units; the live/local choice comes from `alchemy deploy` versus `alchemy dev` through `ProviderLayer.dual`, and stage-dependent props are read next to the resource (`yield* Alchemy.Stack`'s `stage`).
- **`src/Stages` versus Alchemy's stage.** An Alchemy stage is a named instance of a stack with its own state (`--stage`, `test_$USER`, `pr-*`). Ours are environment bootstrappers (dev-guest containers, Proxmox VE in QEMU, an OpenBao dev server) used only by `test/` and `scripts/check-stress.ts`. They belong under `test/` (fixtures/harness), named for what they make; "check stage" can stay as a word for the CI step that runs them.
- **Tests mirroring src.** Roughly: `test/<Area>` per provider. Gaps: Forgejo is tested only through `test/Components/Forgejo.test.ts`, Cloudflare through `test/Components/Edge.test.ts`; `Owner.ts`, `Process.ts` have no tests. Fakes and stubs (`test/Cloudflare/Fake.ts`, `test/UniFi/Stub.ts`, `test/Technitium/nodes.ts`) are fine where they are. Provider tests use `Test.make` + `test.provider` as Alchemy's testing pages describe.
- **Should providers follow Alchemy's package shape?** Mostly they already do (`Resource<…>` per type, `Provider.effect`, `Providers` collection, namespaced `index.ts`, typed errors per provider). Differences: `providers` is exported as a value, not `providers()` (`src/*/Providers.ts`); several resources share a file (`Proxmox/Lxc.ts` holds two, `OpenBao/Jwt.ts`, `Mount.ts`, `Ssh.ts` two each) where Alchemy keeps one per file; credentials arrive four ways (Distilled `Credentials` for Proxmox, `Login` service for Technitium, `RouterConnection` for UniFi, a `Connection` prop on every Forgejo resource) where Alchemy uses a lazily resolved credentials service (`yield* yield* Credentials`) per package; every `list` is `Effect.succeed([])`, so `alchemy nuke` sees nothing; no provider installs `DeployRetry.policy` (U1). Following the shape is worth it for the first three; the Forgejo prop is deliberate (it orders resources after the Forgejo they name).

## Second opinion

One sol-loop round with GPT Sol (gpt-6.2-sol), verdict CHANGES, 3 blockers and 10 shoulds. All were checked against
the code and accepted:

- Verdicts changed: tunnel ingress REAL-LIMIT → USE-UPSTREAM (U4; `Tunnel.Configuration` has `read`); restic's mark USE-UPSTREAM → KEEP (K10; `Action` has no `read`, the proposed `cat config || init` would init on bad credentials).
- Fixes corrected: F1 (the UniFi refusal also runs through the HTTPS stub), F2 (a URL-only session cache would reuse one login for another), F4 (a sweep only in `bun run test` misses direct `bun test` and the killed-run test; `Docker.Container` drops volumes without `-v`; fifth caller), U1 (unwrap `reason.cause` before the pin check).
- Claims corrected: R11 (the Lxc guard covers neither gap; `observe` also does resolved admission without `read`; Technitium has its own S4 guard), R8 (race unverified), R3 (shared stream ticker), R5 (`deleteMany` per-key errors).
- Added: OpenBao's kept-fields and empty-allowlist behaviours (folded into R4).
- Agreed as written: F3, R1, R2, R4 (`/32`), R6, R7, R9, R10, R12.
