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
- **Arcane goes away** (owner). Research Cruise gets its own small Alchemy stack in its own repository, deploying
  to mantis through the Docker provider. Still one owner per thing: that repository owns the app.
- **PDM stays**, set up by the Host provider.
- **Guests stay normal, managed machines**, updating themselves as today. Not immutable/rebuilt-on-change.
- **Every guest runs an SSH server** (owner; replaces "Guests run no SSH server" in infra-as-script's `decisions.md`): certificates
  only, short-lived, signed by OpenBao's SSH CA as CI's are today; no passwords, no authorized keys. Reachable
  only from the deploy runner and the admin networks; still not over Tailscale.
- **Cutover may rebuild from scratch** (owner): destroy the guests, deploy the desired state, restore only the
  data from backups. Limits are under "Phases", step 6.

## What goes away, and why

These exist only because of the current tools:

| Today | Replaced by |
|---|---|
| `services/tofu-state` (PostgreSQL on zoltan), the states' passphrase | Alchemy's state, in a RustFS bucket (to verify, open question 1) |
| `require-main.sh`, "commit the encrypted files after the run" | Nothing in Git changes during a run |
| `inventory/hosts.yml` + Jinja | Typed `inventory.ts` |
| Python in guests, Ansible's `pct exec` connection | Host provider over SSH |
| `ops/scripts/ci-apply.sh` allow-list, typing `destroy <n>` | A typed plan policy: resource kinds that are never replaced or destroyed without an explicit flag |
| ansible-lint, OpenTofu formatting, rendering templates with fake secrets | `tsc` and tests against the dev stage |
| Arcane | Research Cruise's own stack |

Kept, because they are real needs: Traefik with CrowdSec, OpenBao, Forgejo and its runners, Technitium on two
guests, RustFS, Samba, restic backups, smartd and disk alerts, PDM, Renovate, Trivy, Discord alerts, the YubiKeys.
sops stays only for the bootstrap secrets (OpenBao's seal key and root token, the router's login).

## Design

Layers, each using only the one below:

1. **Stack** (`stack/alchemy.run.ts`): wires components to machines; the stage picks live or local providers.
2. **Components** (`stack/services/*`): one per platform service, what each `services/<name>/` is today. A
   component returns its Docker resources, its Traefik route, its DNS record and its backup job.
3. **Providers** (`providers/*`): resources, each with a live and a local implementation (`ProviderLayer.dual`).
4. **Clients**: `@distilled.cloud/*` (proxmox, unifi, docker, forgejo, technitium, discord, …). OpenBao has none:
   we write one.
5. **Effect**: layers, schema, config. Secrets come from OpenBao or sops at run time, never stored in state.

Typing turns rules into compile errors: a Traefik route can't name a service that doesn't exist; a component that
declares a volume must declare its backup (rule 7); DNS records and firewall rules come from the inventory, not
kept by hand.

### Providers

| Provider | Resources | Live | Local (dev stage) |
|---|---|---|---|
| Proxmox | Lxc, Vm, template download | PVE API. Start from `joelhooks/alchemy-proxmox` (adopt existing guests, never replace) | Incus |
| Docker | Container, Network, Volume, Image | Each guest's Docker socket, over its SSH connection | Local Docker daemon |
| Host | File, Package, Service, Command | SSH (below) | `incus exec` |
| UniFi | Networks, DHCP, firewall | Router API through the proxy | In-memory fake |
| OpenBao | Mounts, policies, auth roles | OpenBao API | `bao server -dev` container |
| Forgejo | Repos, runners, secrets | Forgejo API | Forgejo container |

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

- **dev** (seconds): Incus for guests, local Docker for services, a fake router. Test containers get
  `dns_search: ["."]` and ACME points at an address that answers nothing (lessons in infra-as-script's `AGENTS.md`).
- **check** (before every deploy, also in CI): Proxmox VE in a local QEMU VM resumed from a memory snapshot, on a
  throwaway overlay; includes a restore drill from real restic snapshots.
- **live**: the router, torus and kestrel.

## Open questions

1. Where Alchemy can keep state: confirmed only local files and Cloudflare. If it can't use S3 (RustFS), write a
   state backend.
2. How CI's read-only plans on pull requests work: the program needs read-only logins for every provider.

## Phases

Local (now):

0. **Toolchain:** Bun, Effect, Alchemy, lint and type checks, a local smoke stack. Done 2026-12-03.
1. **Local environment:** dev and check stages; providers Proxmox, Docker and Host with both implementations;
   tests.
2. **Components:** port each service from infra-as-script's `services/` into a component, tested in dev and check.

Live (later, each started by the owner and verified live):

3. **Read-only spike:** plan against the live guests with a read-only token and adoption; compare with OpenTofu's
   plan. Answers open question 1.
4. **Research Cruise:** its own stack in its repository; remove Arcane.
5. **Network:** the router from OpenTofu to Alchemy, by adoption (the router is never destroyed).
6. **Cutover by rebuild:** destroy the guests, deploy, restore data from restic. Never destroyed: the `tank` pool's
   disks (the backups live there, and there is no off-site copy) and the router. Needs the owner's yes per target
   (rule 7) and a restore already proven in the check stage. Bootstrap runs from the laptop: the state, OpenBao,
   Forgejo and the runners are among what is rebuilt.
7. **Retire infra-as-script:** move its still-true docs (state, decisions, recovery) here, then archive it.
