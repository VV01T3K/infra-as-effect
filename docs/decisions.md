# Decisions

What was decided and why. Newest first within each section. Change one only with the owner's agreement, and
record the new reason here.

## Repository

- **GitHub gets a private mirror; a public package later** (2026-12-07, owner). Forgejo stays the source, its CI and
  its runners. From phase 4 Forgejo pushes a private mirror to GitHub, as infra-as-script's is. A public repository,
  if any, holds only the generic providers (Proxmox, Technitium, UniFi, OpenBao, Forgejo) as a package, started with
  fresh history and scanned with gitleaks before the first push, never this repository's history: its stacks name
  the lab's hosts, addresses and layout.

## Access and secrets

- **Alchemy's Docker provider is patched to log environment names, not values** (2026-12-07, owner). Its run log
  (`.alchemy/log`) records every deploy at Debug, and the provider logged each container inspect (`Config.Env`) and
  put swarm `--env NAME=VALUE` arguments in its errors, so secrets passed as environment variables landed there.
  `patches/@alchemy.run%2Fdocker@*.patch` (`bun patch`, applied on install) writes `NAME=<redacted>` instead
  (`test/providers/Docker/Environment.test.ts`). An Alchemy upgrade makes the patch again; drop it once Alchemy
  stops logging environment values.
- **Services take their secrets as files, never as environment variables** (2026-12-07, owner; replaces "as
  environment variables" of 2026-12-05). Docker recommends files for secrets because they avoid accidental leaks:
  an environment shows in `docker inspect`, passes to every child process and lands in debug dumps (Alchemy's run
  log records each container's inspect, `Config.Env` included). Files don't protect against a compromised container
  or root on the host: either can read them. Each secret is mounted read only at `/run/secrets/<name>`, Compose's
  convention, from a folder on the target only root may enter (`secretFiles` in `src/Target.ts`), and the app is
  pointed at it by its `*_FILE` variable or file option. An env file doesn't count: Docker turns it into the same
  environment.
- **The deploy runner takes jobs from any branch of its repository** (2026-12-05, owner; as infra-as-script's of
  2026-11-18). Forgejo can't limit a runner to a branch. OpenBao enforces the split: the deploy role allows only
  `refs/heads/main` from the deploy runner's address, so a job on another branch is refused (400) and one on the
  check runner too (403).

- **OpenBao opens itself with a static seal key on its machine** (2026-12-12, owner; as infra-as-script's of
  2026-11-18). The key is a file in OpenBao's secret folder on zoltan, next to its data, so a restart or a rebuild from
  a backup opens without anyone. The trade-off: root on zoltan reads both the key and the data, so it reads
  everything OpenBao holds; and losing the key loses the data and every snapshot of it (its copy is a bootstrap
  secret, in sops). Rejected: unsealing by hand after every restart (CI stops until the owner is at a laptop).
- **OpenBao's backup logs in only from inside its container** (2026-12-12). The nightly dump takes a raft snapshot
  with an AppRole role that has no secret ID but takes logins, and its tokens, only from 127.0.0.1, which only a
  process in OpenBao's own container has: `docker exec` there is root on zoltan, which holds the seal key and the
  data already. Its token reads snapshots only. No secret for the backup is kept anywhere. OpenBao is initialised
  outside the stacks (`initialize`, from its machine), as it comes up alone: its root token and recovery key are
  bootstrap secrets.

## Providers

- **Docker engine hosts allow 64 SSH sessions per connection** (2026-12-07, owner). The Docker providers reach an
  engine as Docker documents it, `DOCKER_HOST=ssh://`, over the `SshClient`'s ControlMaster connection; each dial of
  the Docker CLI is one session on it, beside the client's own commands (at most 10). sshd's default `MaxSessions` of 10
  refused sessions ("Session open refused by peer"): a plan reads every resource at once, so a host's Docker resources
  each hold a session together. Measured on the Proxy test's guest with the limit lifted: 18 at once, one per Docker
  resource on that engine (6 containers, 6 networks, 6 images). 64 leaves room for the client's 10 and 54 Docker
  resources, three times that stack; a session costs a process on each end. The dev guest's `sshd_config` sets it, and
  the lab's Docker engine guests need the same line before their first plan over SSH. Rejected: forwarding the engine's socket instead (relied on
  undocumented `PermitOpen` behaviour), a limiter in the tests (the Docker CLI's sessions bypass our client, and deploys
  would still fail), a second master connection for Docker (the Docker CLI alone held 15 sessions at once, past 10 on
  any one connection).
- **Credentials from outside the stack come from a lazy `Credentials` service** (2026-12-06; audit). Cloudflare,
  OpenBao, Technitium and UniFi each take a `Credentials` service whose value is an effect, run only when a call needs
  it (`yield* yield* Credentials`), as Alchemy's packages and Distilled's SDKs (Proxmox) do: building the providers
  never reads them, and a stack that never calls one (UniFi's local mode) gives it `Effect.die`. Forgejo's
  administrator is made by the stack's own Forgejo, so it stays a prop of every Forgejo resource, which orders each
  after the Forgejo it names.
- **Distilled calls retry with Alchemy's `DeployRetry.policy`** (2026-12-06; audit U1), on every SDK that has a
  `Retry` service (Cloudflare, Forgejo, UniFi). UniFi's leaves out a refused certificate pin, refused again on every
  attempt, and never retries a create (owner): router objects carry no tags, so a create sent again after its answer
  was lost would make a second object that the state never records. Proxmox's and Technitium's clients have no retry
  service.
- **An attribute dependents wait on is not stable** (2026-12-06). Components order their steps through attributes:
  a file names the package's `host`, so it is written after it; an ACL names its user's `userid`. Alchemy hands an
  attribute a resource marks stable to its dependents as a plain value, with no edge to wait on: when a package and
  the service after it both had to be put back in one deploy, the service started before the package was installed.
  So `host` stays out of the Host, Pdm and Tailscale resources' `stables`, and `roleid` and `userid` out of
  Proxmox's Role and User; a dependent of a resource that updates plans an update too, which changes nothing when
  nothing differs. A whole resource handed on as a prop reaches its dependent as its stable attributes too (2026-12-07):
  `Guests.lxc` maps it (`Output.map(Output.of(guest), …)`) so the SSH setup waits for the guest's update. The
  edge itself stays while a resource with attributes that aren't stable updates: `Proxmox.LxcRestart` takes the
  guest whole and its plan still waits for the guest (checked 2026-12-12); it plans from its own props, so it needs
  no more. The edge is lost when every attribute is stable, as with the restart's `node` and `vmid`.
- **Bind mounts and device passthrough go through `pct set` over the machine's root SSH** (2026-12-12, owner). Proxmox
  VE allows both only to `root@pam` ("mount point type bind is only allowed for root@pam"), so an API token can't set
  them. A guest's `bindMounts` and `devices` are sent as `pct set` over the SSH connection that `Proxmox.LxcSsh` already
  uses as the machine's root; everything else still goes through the token, a bind mount's removal or revert too
  (Proxmox VE checks only `VM.Config.Disk` for those). A device's removal or revert is root's. Root acts only where
  the token could have: it needs `VM.Config.Disk` on the guest itself, propagated or not (as Proxmox VE asks of a
  mount point). Root's part goes first and `pct set` carries the digest of the configuration the changes were worked
  out from, so a guest changed in the meantime fails instead of changing. The digest is a concurrency check, not proof
  of which machine the SSH connection reached: that rests on the SSH client's host list and the lab CA's host
  certificates, as for `Proxmox.LxcSsh`. A new guest gets them right after the token makes it, from the read that
  shows it still carries the stack's tag. The stack's `SshClient` is needed only for these: a stack without one plans
  and changes other guests, and one with bind mounts or devices fails before anything is made. Options the props
  don't describe (a bind's `mountoptions`, a device's `mode` or `deny-write`) stay, a pending bind's too, never a
  storage volume's. On a running guest, adding a bind mount or a device applies at once; changing or removing one
  waits for the restart, as other keys do. Mount points and devices may not nest: Proxmox VE mounts in path order
  only at start and passes devices in before mounts, so one added to a running guest above another would hide it.
  Storage names must be storage IDs: a path there would mount the machine's directory as a bind. Accepted
  (2026-12-12, owner): swapping a running mount for one at a parent path (a volume at `/srv/media` for a bind at
  `/srv`) mounts the new one at once, hiding the old until the restart step; if another change of that deploy fails,
  until the next successful deploy restarts the guest. Rare and recoverable, and writes meanwhile land where the
  props ask, so no machinery for it. Rejected: a root@pam password login for the
  API (a password where certificates suffice). Open (2026-12-13, engine gap): a guest someone makes at the vmid
  between the plan and the apply of a create is taken over as if adopted, root's part included. Alchemy checks
  ownership at plan time for a create and doesn't check again at apply; for an adopted delete-first replacement it
  admits the guest without handing over what it found, so the provider can't tell the two apart. A provider-side
  refusal broke adoption; the fix belongs in the engine (admit at apply, and pass the admitted observation on).
  The same holds, with no race, for a guest declared at an id another one left with `renamedFrom`: Alchemy skips
  the adoption probe for it, so a guest already at its vmid is taken over at the first deploy. Until the engine
  probes it, a renamed guest's old id is not used again.

## Proxy

- **CrowdSec's bouncer runs in two modes** (phase 3). Public routes fail closed and LAN routes fail open, so an
  outage of CrowdSec doesn't lock the owner out. The plugin's stream mode keeps CrowdSec's health in one flag for the
  whole Traefik process (v1.8.2 `bouncer.go`), so it can't do both. Public routes use mode `none` (ask at every
  request, refuse when CrowdSec can't answer); LAN routes use `live` (let through when it can't, clean answers cached
  for `decisionCacheSeconds`). Only `none` never reads that shared cache, so a client let in on a LAN route is never
  let in on a public one from it. Drop when the plugin keeps stream state per middleware.
- **PEM certificates are checked with Bun's parser, not Go's** (2026-12-13; known limit). `src/lib/Pem.ts` takes a
  backend's `tls.ca` or the apps proxy's certificate only when each block parses as an X.509 certificate in Bun
  (BoringSSL), and writes it rendered anew. Traefik reads it with Go's `crypto/x509` (Go 1.23 and later), which is
  stricter: a certificate with a negative serial number (`openssl req -x509 -set_serial -7`) passes here. In a
  backend's CA, Go drops that certificate without a word: when no other CA in the bundle is usable, Traefik trusts
  nothing for that backend and its requests fail. As the apps proxy's certificate, Traefik fails to load it, logs that,
  and is left with no certificate to serve, so TLS handshakes fail. Accepted: such certificates are rare, and either
  failure shows in the first request through the route, never as a wrong trust.
  Rejected: a Go checker run at plan time (another toolchain in the repository for this one case).

## Forgejo

- **Only `Forgejo.Instance` waits for Forgejo** (2026-12-06, owner; audit F2). Its `reconcile` polls the health
  check, and again for each new container (`revision`). The other resources take a connection that depends on it and
  fail when Forgejo doesn't answer, after only the client's deploy retries (some 20 seconds), so a Forgejo that went
  down mid-deploy fails the deploy instead of holding every resource for minutes. Plans and deletes don't wait either.
- **Forgejo's backup is its data volume as a tar, taken while its container is paused** (phase 3 step 9). The SQLite
  database and the repositories are then one moment, as after a power cut, which SQLite recovers from; a restore
  unpacks the tar into an empty volume before Forgejo starts. The pause lasts as long as the copy, seconds in a
  one-person lab. Rejected: `forgejo dump` (its database comes back only by importing SQL, a second restore path).

## Tests

- **Check-stage package installs go through a local allowlisted Squid mirror over QEMU `guestfwd`** (2026-12-13).
  With `restrict=on` and no mirror, `apt-get -qq update` in `Host.Package` waited on DNS retries across unreachable
  sources (240 s on the Proxmox node, 71–195 s on Debian guests depending on whether DNS refused or blackholed),
  and the node carried no pre-cached packages. One shared Squid container per `images/check-pkg-mirror` image hash
  (pinned Alpine + Squid, serialized with `flock`, owning its single bounded 2 GiB `cache_dir` volume so parallel
  workers and worktrees share cached packages without racing on Squid's `swap.state`) runs with public resolvers and a
  strict host/protocol/port/method allowlist (`proto HTTP` and `dstdomain -n`, disabling reverse DNS on numeric IPs):
  port 3128 is a forward proxy for apt (`GET`/`HEAD` on port 80 to `deb.debian.org`, `security.debian.org`,
  `download.proxmox.com`, `dl-cdn.alpinelinux.org`; `CONNECT` only to `pkgs.tailscale.com:443`), port 3129 is a
  reverse-proxy accelerator dedicated to `dl-cdn.alpinelinux.org:80` for Alpine `apk`, and everything else gets 403.
  Only HTTP 200 package archives with no query string (`^/[^?]*\.(deb|udeb|apk)$`) are cached (`cache allow` +
  `store_miss allow`, `negative_ttl 0 seconds`); mutable indices (`InRelease`, `Release`, `Packages*`,
  `APKINDEX.tar.gz`), query URLs, and all error responses (including 410) are never cached, preventing
  `InRelease`/`Packages` hash mismatches on repositories without `Acquire-By-Hash`. Because Tailscale uses HTTPS over
  `CONNECT`, installing Tailscale still needs internet access even with a warm cache. This shared mirror container, its
  network and its cache volume are a deliberate exception to Alchemy fixture-stack ownership (below): one Squid daemon
  must own its `cache_dir` across parallel workers and checkouts, so old mirror hashes stay until pruned via
  `--filter label=infra-as-effect-check` (as `check-pve` cache volumes do). Incoming QEMU `hostfwd` listeners (API,
  SSH, and dynamic `forward`) bind exclusively to each stage's own private-network IPv4 address (`CHECK_PVE_BIND`), so
  runs sharing the mirror bridge cannot reach one another's stage ports. Because dropping pre-cached template packages
  speeds up `first-boot.sh`, `check-pve build` waits for `systemd` to reach `running` before dropping dead boot caches,
  warming `/api2/json/version`, and freezing the snapshot so resumes start fully booted. QEMU keeps `restrict=on` and forwards only `10.0.2.250:3128` and `10.0.2.250:3129` to that container via
  `guestfwd`; check-stage `apt.conf.d/99-check-proxy` and Alpine `/etc/apk/repositories` point at them, eliminating DNS
  lookups inside the VM, removing pre-downloaded package lists from `images/check-pve/Dockerfile`, covering any package
  (including on the node), and exercising real `apt-get update` and signature verification without changing live
  providers. Rejected: a hand-written caching proxy (cache consistency, error-caching and concurrency edge cases belong
  in an off-the-shelf proxy), pre-installing packages (weakens what `Host.Package` proves), failing unreachable sources
  fast while keeping template caches (doesn't cover uncached packages or the node, and forces a full VM snapshot
  rebuild whenever a package is added), or giving the VM general outbound access.
- **Check-stage VMs share guest RAM copy-on-write via `memory-backend-file` (`MAP_PRIVATE`)** (2026-12-12). With
  `mapped-ram`, every resumed Proxmox VE VM read ~2.8 GiB into private anonymous memory (~3.2 GiB anon each), so 3–5
  concurrent check-stage files took ~10–14 GiB, thrashed swap and disk I/O (25–125 s resumes), and timed out. Saving
  the first boot's RAM into `/cache/ram` (`share=on` on a build-only `/ram` tmpfs, copied sparsely after pausing) with
  `x-ignore-shared` writes ~1 MB of device state (`/cache/state`), and each resume maps `/cache/ram` with
  `share=off,readonly=on,rom=off,reserve=off`: warm resumes answer in ~1.5–2.3 s, clean guest pages stay shared once in
  the host page cache (~1.7–1.8 GiB across the active PVE daemons), and each VM allocates only its private dirty writes
  (~200 MB idle, ~1.2 GiB while running LXC tests). On a cold host page cache (0 MB cached), a single VM faults ~1.6 GiB
  from `/cache/ram` and takes ~10.1 s for SSH+clock (0.6 s for `/version`); three partially warm VMs took up to 5.2 s
  for SSH+clock and 11.2 s for `/version` (24.1 s total), and three cold VMs under full-check load exceeded a 10 s SSH
  banner timeout. `Check.stage` therefore stops the snapshotted `chrony` and waits for `READY` over one SSH session
  (60 s connect, 90 s total deadline) before sampling host UTC and writing it to stdin to step the clock, followed by a
  60 s deadline on `/api2/json/version`. Rejected: pre-reading `/cache/ram` on the host before resuming (measured 19.4 s,
  bloated page cache to ~4.6 GiB, and slowed Docker container create/delete 10×), one shared Proxmox VE VM across test
  files (would couple tests through shared tokens, SSH CA, network attachments, and leftover guests on failure, and would
  need an external lifecycle daemon across `bun test` workers), disabling PVE daemons or enabling
  `virtio-balloon-pci,free-page-reporting` on `readonly=on` (saved only ~0.1% idle CPU and ~240 MB of already-shared
  clean pages; `free-page-reporting` fails `ram_block_discard_range` on a read-only backing file).
- **Test concurrency is capped with longest-first scheduling; fixture images build once and dev guests are capped**
  (2026-12-12). `bun test --parallel=6 --timings=test/timings.json` avoids spawning 20+ workers and 28 concurrent
  `docker build` processes at once; `src/lib/DockerImage.ts` caches local image builds by content hash with a file lock
  so parallel workers build once; Alpine and Debian dev guests default to 2 CPUs / 1024 MB instead of claiming all host
  threads and RAM.
- **One full check per Docker engine at a time** (2026-12-07, owner). A full `bun run check` takes about 6.6 GB and
  a load of 25 on the development laptop; two at once swap and time out. Agents sharing a computer run at most one
  focused test file each while another check runs. No lock enforces it: a broken overlap only fails, and is re-run.
- **The whole lab is built in the check stage by its own command** (phase 3 step 9). `bun run lab:check` builds it
  from nothing (`test/Lab/`, files named `*.lab.test.ts`); `bun run test` skips those. The VM takes 8 GiB and every
  guest runs at once, too much beside the rest of the suite on the development laptop (it ran out of memory on
  2026-12-12 with two check-stage runs at once). Providers on this computer reach the guests' APIs through the
  stage's forwards: `FetchHttpClient.Fetch` sends a request for a guest's address there and checks the certificate
  against the guest's name (`test/fixtures/GuestReach.ts`). The lab's stacks keep their state in memory, as
  `test.provider`'s do: they are the test's subject, and all they make is in the stage, which the next run after a
  killed one makes again; a killed run leaves only a tag of Traefik's image, built the same each time, on this
  computer.
- **The restore drill rebuilds with fresh state and adoption** (phase 3 step 9). After seeding and backing up, every
  stack is removed and the guests destroyed; `tank` (the restic repository, Samba's share) stays. The second build
  starts from empty state, as phase 4's drill from a copy of the real snapshots must, so it deploys with adoption:
  `tank`'s repository and share folders are kept on removal and taken over, and so is everything OpenBao held once
  its snapshot is back. OpenBao's snapshot goes back right after `initialize`, before anything reads a secret.
  Forgejo's and Technitium's volumes are restored once their containers have started on empty ones, and the
  services deployed again, since a volume's name is known only once the stack makes it; restoring into a volume
  before its container first starts would need the components to take a snapshot to restore from.
- **The check stage hosts guests as the lab does, with no way out** (2026-12-07; phase 3 step 9; package-caching
  part superseded 2026-12-13 by the allowlisted Squid mirror above). Originally its templates carried the packages the
  lab's guests install in their package caches, downloaded when the image was built (as the dev guest images still do),
  with no mirror access; that part is replaced by the allowlisted Squid mirror over `guestfwd` while keeping
  `restrict=on`. Still current: the node's SSH takes a key made at build time, used only to step the clock and make it
  trust the run's `CertificateAuthority`; guests are reached through the node (`ProxyJump`) and their ports through
  ports of the stage container (QEMU's `hostfwd_add`). The stage container has a network of its own outside Docker's
  pools: QEMU hands a forwarded connection on from this computer's address on that network, and a guest's Docker engine
  holds the default pools, so an answer to 172.17.0.1 stayed in the guest. Right after resuming (before the first API
  call), the stage steps the VM's clock to host UTC and restarts chrony: the resumed clock lags the snapshot's age until
  stepped (230 s seen), so certificates signed now would not be valid yet and a later chrony step would expire
  pveproxy's socket timeout mid-request. cloudflared dials an edge
  that answers nothing (`edge`): looking Cloudflare's edge up fails in the stage, and then it exits and Docker restarts
  it again and again. A stand-in resolver the lab's DNS forwards to doesn't do: Technitium validates DNSSEC and no
  stand-in proves an answer unsigned. Open (2026-12-13, engine gap): `@alchemy.run/docker` reads a container between
  restarts as off its networks, plans an update and fails on `network disconnect`, so a container that crash-loops
  blocks every deploy of its stack. Rejected: giving the VM general outbound access, or a proxy in the container for
  forwarded ports (another process per port).
- **Fixture networks take a /27 of 172.16.0.0/16** (2026-12-06). Docker's default pools hold about 30 networks on an
  engine, in /16 and /20 blocks, and two runs' fixtures on one engine need more at once. 172.16.0.0/16 is outside
  those pools and unused by the lab. A stack starts at a slot hashed from the checkout's id and its name and takes
  the next one while Docker answers that another network holds it (`test/fixtures/Stack.ts`).
- **Fixtures' containers and networks are owned by Alchemy state** (2026-12-06, owner; audit F4). Each fixture is a
  named stack in the worktree's `.alchemy` (`test/fixtures/Stack.ts`); the next run of the same name destroys what a
  killed run left, as Alchemy's own durable scratch stacks do. No label sweep and no lock: fixtures that may run at
  once take names of their own. Docker names carry an id drawn once per checkout, so checkouts at one path that share
  a Docker engine (CI jobs) differ. Only temporary directories still name their process (`src/lib/Owner.ts`).
  Provider tests keep `test.provider`'s in-memory state: what they make is the subject, not a fixture. The local
  Proxmox suite empties its own node, which no other run uses, before and after it runs.
- **Tests inject faults from test code** (2026-12-06, owner; audit F1): a refusing wrapper around the local Proxmox
  node (`Lxc.dev.test.ts`) and around the in-memory UniFi router (`test/providers/UniFi/Refusing.ts`), never a knob in
  `src`.
