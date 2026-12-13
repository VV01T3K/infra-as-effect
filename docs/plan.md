# Plan

Agreed with the owner on 2026-12-02. This repo replaces
[infra-as-script](https://git.lab.wsiwiec.com/voitech/infra-as-script) (OpenTofu + Ansible + Arcane) with one
[Alchemy](https://github.com/alchemy-run/alchemy) program in TypeScript and Effect: network, Proxmox machines,
guests, the setup inside them, and the platform services. infra-as-script is the reference and the rough target:
its `docs/state.md` says what really runs, its `docs/decisions.md` why. Until cutover, it alone deploys.

## Decided

- **One program for everything** (owner). Alchemy v2 is a beta and most providers we need don't exist; that is
  accepted. We write and maintain our own providers with agents, on top of the
  [Distilled](https://distilled.cloud/) clients where one exists, and move to third-party providers if good ones
  appear.
- **No Ansible.** In-guest and host setup are Alchemy resources too (see "Host provider").
- **Local only for now** (owner, 2026-12-02): everything is built and tested against local stages; nothing in
  this repo touches a lab machine until the owner starts the live phases.
- **Arcane goes away** (owner). The owner's public apps deploy with Alchemy from their own repositories, which say
  nothing about the lab: an app's stack declares only the app and reads where it goes from the Platform stack at
  deploy time (owner, 2026-12-06; see "Public apps"). Still one owner per thing: the app's repository owns the app,
  this one where it runs.
- **PDM stays**, set up by the Host provider.
- **Guests stay normal, managed machines**, updating themselves as today. Not immutable/rebuilt-on-change.
- **Every guest runs an SSH server** (owner; replaces "Guests run no SSH server" in infra-as-script's `decisions.md`): certificates
  only, short-lived, signed by OpenBao's SSH CA as CI's are today; no passwords, no authorized keys. Reachable
  only from the deploy runner and the admin networks; still not over Tailscale.
- **Cutover rebuilds side by side** (owner, 2026-12-03; replaces "destroy the guests first"): new guests get new
  IDs and take over the addresses; the old ones are backed up (vzdump) and stopped, not destroyed, so rolling back is
  stopping the new and starting the old. Old guests are destroyed one by one after the owner's yes (rule 7).
- **CI and agents deploy** (owner, 2026-12-03): no step needs the owner's laptop or YubiKey. Agents get short-lived
  OpenBao credentials; the guardrails (plan policy, approval for destructive or unusual changes) are what make that
  safe.

## What goes away, and why

These exist only because of the current tools:

| Today | Replaced by |
|---|---|
| `services/tofu-state` (PostgreSQL on zoltan), the states' passphrase | Alchemy's state in Cloudflare R2 ("Target architecture") |
| `require-main.sh`, "commit the encrypted files after the run" | Nothing in Git changes during a run |
| `inventory/hosts.yml` + Jinja | Typed `src/Inventory.ts` |
| Python in guests, Ansible's `pct exec` connection | Host provider over SSH |
| `ops/scripts/ci-apply.sh` allow-list, typing `destroy <n>` | A typed plan policy: resource kinds that are never replaced or destroyed without an explicit flag |
| ansible-lint, OpenTofu formatting, rendering templates with fake secrets | `tsc` and tests against the dev stage |
| Arcane | Each app's own stack, onto the Platform ("Public apps") |

Kept, because they are real needs: Traefik with CrowdSec, OpenBao, Forgejo and its runners, Technitium on two
guests, Samba, restic backups, smartd and disk alerts, PDM, Renovate, Trivy, Discord alerts, the YubiKeys.
sops stays only for the bootstrap secrets (OpenBao's seal key and root token, the router's login).

## Target architecture

Phase 2's result (2026-12-03). Sources: two independent critiques and an audit of infra-as-script's quirks, each
classified as a real tool limit, self-inflicted, or gone with Alchemy; the owner decided every choice below.

| Area | Target | Why it changes |
|---|---|---|
| State | Alchemy's S3 bucket store on Cloudflare R2: a lease stops two deploys at once; secrets encrypted with a passphrase kept in OpenBao and the owner's password manager. A private bucket, a token for that bucket only, a test that a fake secret never lands unencrypted. Nightly copy in restic; in an outage, deploy from it and `alchemy state migrate` back | RustFS goes; state must survive losing the lab and lock against CI and agents. To verify first: R2's conditional writes and the custom endpoint |
| DNS | Technitium cluster on zoltan and engi, role-agnostic: the code finds the current primary and applies there, promotes the secondary when the primary is lost, rebuilt nodes join as secondaries. DHCP hands out the two guests' own addresses | Keeps the single dashboard. The old "wipe engi's volume" came from always making zoltan primary. `.54/.55` and the `dns-address` script go |
| Proxy | Traefik on zoltan, the only entry point. apps-proxy on mantis stays (`Proxy.AppsProxy`: routes by the apps' labels, keeps forwarded headers from zoltan only); zoltan lists each public app name (`*.wsiwiec.com` public, `*.lab.wsiwiec.com` private, so no wildcard) and forwards it over HTTPS, trusting only apps-proxy's CA (a backend's `tls`). Routes rendered and validated in the program, written atomically | One broken file in Traefik's folder stops all of them loading |
| CrowdSec | Stays, on every route; fails open on LAN routes, closed on public ones | Today an outage of CrowdSec locks the owner out of Forgejo and OpenBao |
| Backups | restic into a plain repository on `tank`; kestrel writes over SFTP with a pinned host key. Off-site deferred (later maybe Google Drive through rclone: restic encrypts before upload) | RustFS existed only for backups; backups no longer depend on Traefik, DNS or S3 keys |
| Recovery order | No cycles: OpenBao comes up alone (its CI login is a separate resource after Forgejo, with a direct `jwks_url`); the router and restic are reached directly, not through zoltan's Traefik | Most of the old 13-step "Losing zoltan" came from these dependencies |
| Guests | The Proxmox provider applies changes Proxmox can do live and shows a needed restart as its own plan step; forbidden and not-found are different errors | The old provider rebooted guests on in-place changes, and once read "forbidden" as "gone" and destroyed every LXC |
| Tailscale | interloper rebuildable: a tagged node, routes approved by `autoApprovers`, auth key in OpenBao. Own zone, /32 routes, grants | Today it must never be rebuilt |
| Cloudflare, Forgejo setup | Tunnel routes, DNS records, WAF, Access, collaborators and tokens in code | Set by hand today |
| Kept as is | OpenBao, Forgejo (main copy), PDM, Samba, ZFS + sanoid, disk alerts, two CI runners | Each earned its place |
| Dropped | RustFS, Arcane, the OpenTofu state database and CI plan/apply logins, test fixtures (`ci-smoke`, `kv/staging/hello`), old names (`caddy`, `komodo`) | Only there for the old tools |

Real limits carried over (from the audit): only root@pam makes bind mounts, devices or features beyond nesting (the
provider sets the first two over the machine's root SSH, docs/decisions.md); a deeper Proxmox permission replaces
the inherited one; Technitium's cluster domain never changes; Alpine asks every DNS server at once (guests ask only
the two lab servers); Docker in an Alpine LXC needs the cgroup delegation script; OpenBao role writes keep omitted
fields, an empty `allowed_critical_options` allows any; the USB bridge quirk.

## Design

Layers, each using only the one below, laid out as Alchemy's `project-structure/file-layout` page describes:

1. **Stack** (`alchemy.run.ts`): the composition root; wires lab units to machines, and `alchemy deploy` or
   `alchemy dev` picks live or local providers. Today a smoke stack: the lab is composed in `test/` until the
   whole-lab step.
2. **Lab units** (`src/<Concern>/`): the platform services, grouped by what changes together: `Proxy` (Traefik,
   CrowdSec, cloudflared, the Cloudflare edge), `Git` (Forgejo, its runners, CI's OpenBao login), `Backups` (restic,
   Samba, the `Data` declarations), `Secrets` (the OpenBao server and its backup's login), `Dns` (a Technitium
   server, one node of the cluster). `src/Target.ts` is what they deploy onto; `src/Inventory.ts` the typed inventory.
3. **Providers** (`src/providers/<Name>/`): one resource per file, a `providers()` function per provider, each
   resource with a live and a local implementation where the stage needs one (`ProviderLayer.dual`).
4. **Clients**: `@distilled.cloud/*` (proxmox, unifi, docker, forgejo, technitium, discord, …). OpenBao has none:
   we write one.
5. **Effect**: layers, schema, config. Secrets come from OpenBao or sops at run time, never stored in state.

Support code that is no provider (the SSH transport, the state store, `Owner`, `Process`) is in `src/lib/`. Test
environment builders (dev guests, Proxmox VE in QEMU, an OpenBao dev server) are in `test/fixtures/`; tests mirror
`src/` under `test/`.

Typing turns rules into compile errors: a Traefik route can't name a service that doesn't exist; a component that
declares a volume must declare its backup (rule 7); DNS records and firewall rules come from the inventory, not
kept by hand.

### Components

Set by Traefik and CrowdSec (phase 3), for every later component:

- A component is a function `(id, props)` that declares its resources under the namespace `id` and returns what other
  components need from it (CrowdSec returns the `bouncer` Traefik takes). It deploys onto a `Target`: the guest's SSH
  name for `Host` resources and its Docker context, over the same connection.
- What it reads from the lab comes from the typed inventory (`src/Inventory.ts`): a route naming a backend that
  doesn't exist doesn't compile; values that type-check but can't work (a name that is no DNS label, a port out of
  range) fail the plan with every problem listed, before anything is written.
- Images: upstream ones pinned by tag and digest, pulled on this computer and loaded over SSH (`pinnedImage`); our own
  built here (`images/<name>/`) and loaded the same way. No guest pulls from a registry.
- Files live in one directory per component on the target (`directory`); a file a container reads at start only is
  in that container's labels by hash, so a change replaces it; a file it watches (Traefik's routes) is written in one
  rename and restarts nothing. Secrets are the exception (`secretFiles`): each component's are in a folder of their
  own that only root may enter, and in its container's labels by revision, not hash.
- Data (rule 7): a component makes a volume or a data directory only through `Data` (`src/Backups/Data.ts`), whose
  `backup` prop is required: `Data.backedUp` (a nightly restic job, with a dump first where the data isn't
  consistent while in use) or `Data.exempt(reason)`. Declaring data without deciding doesn't compile; oxlint forbids
  `Docker.Volume` elsewhere in the lab units. Data is kept when its declaration goes, unless the removal policy says
  `destroy`.
- Backups (`src/Backups/Restic.ts`): one restic repository on the storage machine, written over SFTP by an
  account jailed in it that takes only the writers' keys; each writer pins the storage machine's host key. A job is a
  script in `/etc/periodic/daily` that crond runs; retention 7 daily, 4 weekly, 6 monthly; a failure runs the client's
  alert hook (syslog until Discord's). `Restic.snapshots`, `restore` (with `--verify`) and `check` are the restore
  side. The repository's password comes from OpenBao; the writers' keys are Alchemy `KeyPair`s, sealed in state.
- Settings a stage without a way out needs are props, not forks: ACME against Pebble and pebble-challtestsrv
  (`provider: "challtestsrv"`), CrowdSec `offline` (local API only: its agent installs hub items from the internet at
  every start, so the dev stage doesn't exercise the agent).
- CrowdSec's bouncer runs in mode `none` on public routes and `live` on LAN routes (docs/decisions.md).

Set by Forgejo and its runners (phase 3):

- A service's own secrets are made in OpenBao (`OpenBao.GeneratedSecret`) and reach its container as files, never
  in its environment (docs/decisions.md).
- What waits for a service without calling it through a provider (OpenBao fetching Forgejo's keys) depends on a
  resource that waits until the service answers (`Forgejo.Instance`), not on its container.
- The CI split is OpenBao's to enforce (docs/decisions.md): a job token names no runner, so the deploy role binds the
  repository's ID, `refs/heads/main`, the events and the deploy runner's address (`token_bound_cidrs`).


| Provider | Resources | Live | Local (dev stage) |
|---|---|---|---|
| Proxmox | Lxc, Vm, template download; Role, User, Acl, ApiToken | PVE API (`@distilled.cloud/proxmox`); adopts existing guests, never replaces without a flag | Dev-stage guest containers |
| Docker | Container, Network, Volume, Image | Each guest's Docker socket, over its SSH connection | Local Docker daemon |
| Host | File, Package, Service, Command (apk and OpenRC, apt and systemd) | SSH (below) | SSH to dev guests (Alpine, Debian): one implementation |
| Pdm | Remote | `proxmox-datacenter-manager-admin` over SSH | Debian dev guest |
| Tailscale | Node | `tailscale` over SSH | Debian dev guest, logged in to a Headscale container |
| UniFi | Network (with DHCP), FirewallZone, FirewallPolicy, FixedClient, DevicePort; the `Router` component (`src/Router/`) declares them all | Router API directly, its certificate pinned (no proxy in the path): Integration API with a key, fixed addresses and switch ports through the classic API's login (a port write reads its device and writes the whole list of overrides back, one at a time). Adopts existing objects by name, MAC or id; a change that needs a new object fails the plan without `allowReplacement`; a port is always there, so it is taken over only when adopted, and removing it leaves its settings | In-memory fake (`src/providers/UniFi/Fake.ts`), the same rules |
| Cloudflare | Alchemy's Tunnel, Tunnel Configuration, DNS Record, Ruleset, Access Application, Zone (lookup), in the `Edge` component; cloudflared next to Traefik | Cloudflare API with a token (`src/providers/Cloudflare`). WAF rules and tunnel routes changed in the dashboard show in `alchemy drift`, not in a plan; `alchemy drift --repair` puts them back | None: tests use a fake of the API (`test/providers/Cloudflare/Fake.ts`) |
| OpenBao | Mounts, policies, auth roles | OpenBao API | `bao server -dev` container |
| Forgejo | Users, repos, collaborators, tokens, runner registrations | Forgejo API | Forgejo container |

### Public apps

The owner's public apps deploy with Alchemy from their own repositories, which must not show anything about the lab
(owner, 2026-12-06). Proved locally in `test/Platform/`; nothing of it runs live yet.

- **The Platform stack** (`Platform`, its handle in `src/Platform/Contract.ts`): per stage, its output is what an app
  needs: the Docker endpoint (`host=ssh://…`), the network the apps proxy finds apps on, the base domain (an app is
  `<name>.<domain>`), the scheme visitors use, the settings of every app's Traefik router (as Docker labels take
  them) and where the apps' secrets are in OpenBao (a kv-v2 path; an app's are at `<path>/<name>`). The values stay
  here and in the private state store, readable to whoever holds its keys, like the rest of the lab's state (only
  secrets are sealed with the passphrase); the app's own state holds what it derives from them. The live stage, with
  mantis's apps-proxy and zoltan's names, comes with the whole lab (the lab drill routes a stand-in app that way); `test/Platform/platform.ts` is a stage on this
  computer (a network and a Traefik routing by labels, as apps-proxy does).
- **An app's `alchemy.run.ts`** declares only the app: `Platform.app(id, { name, image, port, environment, secrets,
  volumes })` and `state: Platform.state` (`test/Platform/app/alchemy.run.ts` is a stand-in). The stage decides:
  at `local`, `dev` or `alchemy dev`'s `dev_<user>` it runs on this computer's Docker, published on 127.0.0.1, its
  secrets from environment variables of the same names, and never references the Platform. At any other stage it
  takes `yield* Platform`: the container goes to the Platform's endpoint, joins its network with route labels, and
  gets its secrets from OpenBao. A stage without a Platform fails the plan, since deploying there is a mistake.
- **Access comes from where the deploy runs**, never from the app's repository: the state store (`STATE_BUCKET_*`,
  `ALCHEMY_STATE_PASSPHRASE`; without them `.alchemy` on this computer), the OpenBao token that reads the secrets
  (`BAO_TOKEN`), and the SSH certificate and `@cert-authority` line the Docker CLI's `ssh` uses for the endpoint.
- **The contract** (`src/Platform/Contract.ts`) imports nothing of the lab, only the state store
  (`test/Platform/Contract.test.ts` checks it), so a public repository can use it as a package. How it is published
  (Forgejo's package registry, or a copy) is decided when the first app uses it.

What Alchemy 2.0.0-beta.88 does here, from its source:

- `yield* Platform` and `Output.stackRef` read the output record that `apply` persisted
  (`alchemy/src/Apply.ts`, "Persist the stack's evaluated outputs") with `state.getOutput` from the deploying
  stack's own store (`alchemy/src/Output.ts`, `isStackRefExpr` in `evaluate`): the app needs the same store as the
  Platform, and the deploy environment's passphrase to open it.
- A missing record fails the plan with `InvalidReferenceError` (same place), so a reference can't be optional: the
  app chooses local Docker by its stage, before any reference. Every plan reads the record again.
- The secrets are read with `Output.mapEffect` on the reference's `secrets`, in the plan and again in apply, once
  per deploy (`runEffectExpr` in `alchemy/src/Output.ts`).
- The Docker endpoint is a prop of each Docker resource (`context`), so a `Docker.Context` made from the Platform's
  output carries the app's resources there; the providers need no settings per app.

Not settled yet:

- Reading the Platform's output takes the write lease of the Platform stack at that stage in Alchemy's bucket store,
  for as long as the deploy's store is open (`alchemy/src/State/BucketState.ts`, `getOutput` is `guarded` like a
  write). So with the bucket, two app deploys at one stage, or an app and the Platform, can't run at once: the
  second fails at once with the lock error. Deploys of apps are serial until Alchemy reads outputs without the lease
  (an upstream change); `.alchemy` has no lease, so local stages don't show it.
- The state store has no access per stack: whatever deploys an app can read the lab's state (sealed with the same
  passphrase). App deploys therefore run only where the lab's do (the deploy runner, from `main`). A store of their
  own, with the Platform writing its output there too, is the way out if that is too wide.
- zoltan's Traefik lists each public name (Target architecture, "Proxy"): a new app is also a line in the inventory
  here.
- App volumes are kept when the app goes (the policy `retain` unless the deploy says `destroy`), but nothing backs
  them up yet (rule 7): the Platform's output can carry what the backups need when the first app with data comes.
- The endpoint pulls the app's image from its registry, unlike components, whose images are loaded over SSH.
- Only the local endpoint is tested; the endpoint over SSH is the Docker provider's, tested in
  `test/providers/Docker`.

### Host provider

One transport for every machine and guest: SSH, both sides certified by OpenBao's SSH engine
([docs](https://openbao.org/docs/secrets/ssh/signed-ssh-certificates/)):

- **Logins:** OpenBao signs short-lived user certificates (hours) for the owner and CI, as CI's today. Every
  template carries the user CA's public key (`TrustedUserCAKeys`); no `authorized_keys`, no passwords.
- **Host keys:** a second SSH mount signs each machine's host key (`HostCertificate`). Clients trust one
  `@cert-authority` line for the lab's names instead of pinning every key in infra-as-script's `inventory/known_hosts`.
- **Bootstrap:** after creating a guest, Alchemy reads its host key once through its Proxmox machine
  (`pct exec`, over that machine's already trusted SSH), has it signed, and installs the certificate. Trust comes
  from the hypervisor, never from accepting a key on first use. VMs do the same through the QEMU guest agent.
- **Network:** sshd accepts only the deploy runner and the admin networks; not Tailscale.

The Docker provider uses the same connection to reach the guest's Docker socket, so no Docker port is opened.
Considered and not needed for one person with YubiKeys: a bastion with session recording (Warpgate), Teleport,
Tailscale SSH.

### Stages

- **dev** (seconds): guests are privileged Docker containers on this computer, local Docker for services, a fake router. Test containers get
  `dns_search: ["."]` and ACME points at an address that answers nothing (lessons in infra-as-script's `AGENTS.md`).
  Incus is dropped (owner, 2026-12-03): LXC-specific behaviour is tested on real Proxmox in the check stage, and
  nothing gets installed on the owner's laptop. Maybe later for CI only.
- **check** (before every deploy, also in CI): Proxmox VE in a QEMU VM with KVM, run inside a Docker container
  (no system QEMU), resumed from a memory snapshot on a throwaway overlay; includes a restore drill from restic snapshots the stage makes of seeded data.
- **live**: the router, torus and kestrel.

## Open questions

1. How CI's read-only plans on pull requests work: the program needs read-only logins for every provider. Check
   then whether reading a VM's disks really needs `VM.Config.Disk` (infra-as-script's claim, unverified).
2. Owner decisions not needed before phase 3 (2026-12-03):
   - Router changes from CI with confirm-or-revert, or owner-only.
   - No standing OpenBao root token (scoped logins; generate-root with the recovery key when needed).
   - OpenBao's seal key on zoltan next to its data (as today), or unseal by hand. Decided (owner, 2026-12-12): the
     seal key file next to the data, so a rebuild opens by itself; root on zoltan reads both (docs/decisions.md).
   - The cosmetic Proxmox and PDM patches: keep, keep only the subscription pop-up hide, or drop.
   - A printed sheet of the root secrets for losing both YubiKeys (today there is no paper recovery key).
3. For the review before switch-over: a copy of the repositories outside the lab (today a GitHub push mirror,
   set by hand), and if so, how. The Forgejo provider has no push mirror resource (owner, 2026-12-05).

## Phases

Four, as few as stay reviewable (owner, 2026-12-03). Each ends on a check anyone can run.

1. **Foundations** (local): the dev and check stages; the Proxmox, Host and Docker-over-SSH providers, each with a
   live and a local implementation. Done when the suite creates and destroys guests through the Proxmox provider in
   both stages, sets up a guest over SSH and deploys a container into it. Done 2026-12-03 (PRs #1-#6).
2. **Rethink** (design, runs alongside phase 1): question the legacy architecture instead of porting it. Every
   service, guest, tool and decision in infra-as-script (and the "Decided" list above) has to earn its place for a
   one-person homelab: keep it, simplify it, replace it with something better suited, or drop it. Earlier
   decisions are inputs, not constraints. Done when this plan describes the target architecture, each change from
   the legacy one with its reason, and the owner has decided every open choice.
3. **The whole lab, locally**: every platform service of the target architecture as a component; the UniFi provider
   (live, and a fake for local stages); OpenBao as the certificate authority and secret store; the Platform stack's
   live stage, for the public apps. Done when one command builds the whole lab from nothing in the check stage,
   restores restic snapshots of seeded data into it, and the services answer. Real snapshots wait for phase 4
   (owner, 2026-12-07): reading them means touching the lab.
   Before the review, update everything to its latest release (owner, 2026-12-13): npm packages (Alchemy, Effect,
   the distilled clients, tooling), Bun, container images, the Proxmox VE install, and whatever else is pinned. Read
   each release's notes for what helps: a fixed engine gap, a workaround or patch that can go (e.g. the Alchemy log
   patch), a new resource that replaces our own code. The whole lab is built and drilled again on the new versions.
   Last step, a review before switch-over (owner, 2026-12-03): with the whole lab built, check what each component
   really costs (provider code, workarounds, test time, flakiness, Alchemy engine gaps such as S13/S4), whether the
   components kept on purpose (CrowdSec, PDM, two CI runners, the DNS cluster, apps-proxy) still earn their place,
   and whether the from-nothing build plus restore works without cycles and how long it takes. Not a new rethink:
   decisions are reopened only on that evidence. The owner answers the open questions here.
4. **Switch over** (live, every step started by the owner and verified live), in order:
   1. if releases came out since the update before the review, update again and rerun the check-stage build and drill;
      read-only plans against the live machines with adoption, compared with OpenTofu's; a restore drill in the
      check stage from a copy of the real restic snapshots on `tank`;
   2. the router by adoption (never destroyed);
   3. rebuild the guests side by side and restore their data; old guests stopped, not destroyed, until the owner's
      yes per guest (rule 7). Never destroyed: the `tank` pool's disks (the backups live there, and there is no
      off-site copy) and the router. Before trusting the NAS, torus's bad memory stick is replaced;
   4. the public apps deploy from their own repositories onto the Platform; Arcane removed;
   5. retire infra-as-script: move its still-true docs (state, decisions, recovery) here, then archive it.

## Phase 1 design

Shared by every phase 1 pull request. Alchemy's conventions apply: `vendor/alchemy/AGENTS.md` ("Reconciler
doctrine", "Typed Error Doctrine", "Provider Modes & Local Providers") and its Docker provider as the worked example.

**Layout**

| Path | What |
|---|---|
| `images/dev-guest/` | Dockerfile of a dev guest: Alpine, OpenRC as PID 1, sshd, dockerd |
| `images/check-pve/` | Dockerfile running QEMU with KVM, and the unattended Proxmox VE install |
| `test/fixtures/DevGuests.ts`, `test/fixtures/ProxmoxVe.ts` | Bring a stage up and down; tests use them as fixtures |
| `test/fixtures/Stack.ts` | A fixture's containers and networks as an Alchemy stack in this worktree's state |
| `src/lib/Owner.ts` | Names the process behind each temporary directory; removes a killed run's |
| `src/lib/Ssh/` | `CertificateAuthority` service and the SSH transport (OpenSSH client) |
| `src/providers/Proxmox/` | `Lxc` (`LxcGuest` and `LxcRestart`); live on `@distilled.cloud/proxmox`, local on a dev guest container; `LxcSsh` sets a guest's sshd up through its machine (`pct exec`) |
| `src/Guests/` | A guest as the lab makes one (`Lxc` and `LxcSsh`), a Docker host in an Alpine guest, and a target on it |
| `src/providers/Host/` | `File`, `Package`, `Service`, `Command` resources over the SSH transport |
| `src/providers/Docker/` | Alchemy's Docker providers over the SSH transport, and `LoadedImage` |
| `test/<path>/*.test.ts` | Tests, mirroring `src/`, that create real guests and destroy them in `afterAll` |

**Dev guest:** a guest of the local Proxmox node (`Proxmox.Lxc` in `alchemy dev`): a privileged container on its own Docker network, `dns_search: ["."]`, no published ports. sshd
accepts only certificates from `CertificateAuthority` (`TrustedUserCAKeys`), presents a host certificate
(`HostCertificate`), no passwords, no `authorized_keys`. dockerd runs inside, for the Docker-over-SSH tests.

**Check stage:** Proxmox VE 9.3 (the ISO and SHA-256 infra-as-script's `inventory/hosts.yml` pins), installed
unattended once into a cached volume; a memory snapshot after boot; each run resumes it on a throwaway overlay and
exposes the API on the stage's private-network address on port 8006. Nothing in it reaches the lab, ACME, or arbitrary hosts: the VM and its
guests keep QEMU's user network with `restrict=on` (and no outbound access while building), no lab DNS, and on resume
only `guestfwd` forwards (`10.0.2.250:3128` for apt, `10.0.2.250:3129` for Alpine apk) to a shared allowlisted Squid
caching mirror (`images/check-pkg-mirror`, bounded 2 GiB Docker cache volume caching HTTP 200 `.deb`/`.udeb`/`.apk`
archives only; Tailscale's HTTPS source uses `CONNECT` and still needs internet even with a warm cache). The image
downloads the ISO and pinned Alpine and Debian templates (pointed at `10.0.2.250:3128`/`3129`) and hands them in. The
node's SSH takes a key made at build time; each run makes the node trust its `CertificateAuthority` (`trust`), and
reaches the guests through the node (`ProxyJump`) and their ports through ports of the stage container (`forward`,
QEMU's `hostfwd_add`).

**Killed runs:** a stage's finalizers remove what it made, but Ctrl-C ends `bun test` without them. A stage's
containers and networks are Alchemy resources of a named fixture stack in this worktree's `.alchemy` state
(`test/fixtures/Stack.ts`), so the next run of the same name destroys what a killed one left. Stages that may run at
once take names of their own: the local state has no lease. Temporary directories name the process that made them,
and the next stage to start removes those whose process is gone (`src/lib/Owner.ts`).

**`CertificateAuthority`:** signs user keys (logins) and host keys. Local implementation: `ssh-keygen` with a CA
key made per run in a temporary directory. OpenBao implementation (`makeOpenBao`): each signing goes to an SSH
engine's `sign/<role>`; the CA keys never leave OpenBao.

**SSH transport:** the OpenSSH client (certificates, agents and YubiKeys work as for a person), one
`ControlMaster` connection per host, `known_hosts` with one `@cert-authority` line, never accept-on-first-use.

**`Proxmox.Lxc`:** props follow infra-as-script's guest entries (node, vmid, hostname, template, cores, memory,
disk, address, gateway, bridge, unprivileged, features). A change that needs replacement fails the plan with a
typed error; existing guests are taken over only with `--adopt`; resources are kept on stack removal unless the
removal policy says destroy.

**Docker over SSH:** Alchemy's `Docker.Context` with `host=ssh://root@<guest>`, using the SSH transport's
certificate and `known_hosts`. The Docker CLI runs `ssh` from `PATH`, so the providers put a wrapper first on it
that runs ssh with the transport's config; Docker's commands then share the transport's connection to the guest,
so Docker engine hosts set sshd's `MaxSessions 64` (docs/decisions.md).
Guests have no registry: `LoadedImage` copies an image from this computer (`docker save`, `docker load` over the
same connection) under a reference of its own, and removes it with the resource.

## State

`src/lib/State/`: `State.bucket` is Alchemy's bucket store (`alchemy/State/BucketState`) over an S3-compatible bucket
through `@distilled.cloud/s3`, every secret sealed with Alchemy's passphrase encryption (`ALCHEMY_STATE_PASSPHRASE`).
The bucket comes from config: `STATE_BUCKET_ENDPOINT`, `STATE_BUCKET_NAME`, `STATE_BUCKET_ACCESS_KEY_ID`,
`STATE_BUCKET_SECRET_ACCESS_KEY`, `STATE_BUCKET_REGION` (default `auto`), `STATE_BUCKET_PREFIX`. The store never
creates or configures the bucket, so a token for objects in that one bucket is enough. Alchemy's AWS store is not
used: it needs KMS, STS and bucket settings R2 doesn't have. Local stages keep `Alchemy.localState()`.

Break glass: `alchemy state migrate --rollback [--stack <s>] [--stage <s>]` copies stages from the bucket to
`.alchemy/state` (sealed the same way) and locks them in the bucket (their lease gets a token that never expires, so
deploys from the bucket fail); deploy with `State.local` meanwhile. `alchemy state migrate --stage <s>` copies the
stage back, removes the local copy and unlocks it. Forward needs `--stage`, since local state also holds the local
stages. The lock records which copy is whole, so a run that stops part way is finished by running it again. Run one
migration at a time, with no deploy of the stage running: Alchemy's lease does not stop a write already in flight.

Rollback reads the bucket, so it is for when R2 still answers but Cloudflare is failing otherwise, or before planned
work on the bucket. If R2 is down entirely, there is nothing to copy from: deploying with `State.local` then needs a
copy of the stage taken earlier. Forward makes local state the truth: it overwrites the bucket's copy of the stage
with it, whatever the bucket holds. `test/lib/State/Bucket.test.ts` runs all of this against RustFS in a container.

**Owner checks on R2 (phase 4)**, before the live stage uses it; the fixture `test/lib/State/fixtures/stack.ts` (its
header says how) deploys a stage of notes with the CLI:

1. Conditional puts: PutObject with `If-None-Match: *` on an existing key answers 412; with `If-Match` at an old
   ETag, 412; at the current one, a new ETag. Two deploys of one stage at once: the second fails with "another deploy
   holds the S3 state lock".
2. Conditional delete: DeleteObject with `If-Match` at an old ETag leaves the object; at the current one deletes it.
   A deploy's lease is gone after it ends (`__lease__.json`), and `state migrate` unlocks a stage.
3. The custom endpoint: `https://<account id>.r2.cloudflarestorage.com`, region `auto`, path-style keys, with a
   token for that bucket only: ListObjectsV2 (with and without `Delimiter`), GetObject, PutObject, DeleteObject and
   DeleteObjects all work, and a redeploy plans no changes.
