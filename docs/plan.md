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
  data from backups. Limits are under "Phases", step 4.3.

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
| Host | File, Package, Service, Command | SSH (below) | SSH to dev guests: one implementation |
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

- **dev** (seconds): guests are privileged Docker containers on this computer (Incus is not installed and system
  installs are off, owner 2026-12-03), local Docker for services, a fake router. Test containers get
  `dns_search: ["."]` and ACME points at an address that answers nothing (lessons in infra-as-script's `AGENTS.md`).
- **check** (before every deploy, also in CI): Proxmox VE in a QEMU VM with KVM, run inside a Docker container
  (no system QEMU), resumed from a memory snapshot on a throwaway overlay; includes a restore drill from real restic snapshots.
- **live**: the router, torus and kestrel.

## Open questions

1. Where Alchemy can keep state: confirmed only local files and Cloudflare. If it can't use S3 (RustFS), write a
   state backend.
2. How CI's read-only plans on pull requests work: the program needs read-only logins for every provider.

## Phases

Four, as few as stay reviewable (owner, 2026-12-03). Each ends on a check anyone can run.

1. **Foundations** (local): the dev and check stages; the Proxmox, Host and Docker-over-SSH providers, each with a
   live and a local implementation. Done when the suite creates and destroys guests through the Proxmox provider in
   both stages, sets up a guest over SSH and deploys a container into it. Toolchain done 2026-12-03.
2. **Rethink** (design, runs alongside phase 1): question the legacy architecture instead of porting it. Every
   service, guest, tool and decision in infra-as-script (and the "Decided" list above) has to earn its place for a
   one-person homelab: keep it, simplify it, replace it with something better suited, or drop it. Earlier
   decisions are inputs, not constraints. Done when this plan describes the target architecture, each change from
   the legacy one with its reason, and the owner has decided every open choice.
3. **The whole lab, locally**: every platform service of the target architecture as a component; the UniFi provider
   (live, and a fake for local stages); OpenBao as the certificate authority and secret store; Research Cruise's
   own stack in its repository. Done when one command builds the whole lab from nothing in the check stage,
   restores real restic snapshots into it, and the services answer.
4. **Switch over** (live, every step started by the owner and verified live), in order:
   1. read-only plans against the live machines with adoption, compared with OpenTofu's;
   2. the router by adoption (never destroyed);
   3. rebuild the guests and restore their data. Never destroyed: the `tank` pool's disks (the backups live there,
      and there is no off-site copy) and the router. Needs the owner's yes per target (rule 7). Bootstrap runs
      from the laptop: the state, OpenBao, Forgejo and the runners are among what is rebuilt;
   4. Research Cruise deploys from its own repository; Arcane removed;
   5. retire infra-as-script: move its still-true docs (state, decisions, recovery) here, then archive it.

## Phase 1 design

Shared by every phase 1 pull request. Alchemy's conventions apply: `vendor/alchemy/AGENTS.md` ("Reconciler
doctrine", "Typed Error Doctrine", "Provider Modes & Local Providers") and its Docker provider as the worked example.

**Layout**

| Path | What |
|---|---|
| `images/dev-guest/` | Dockerfile of a dev guest: Alpine, OpenRC as PID 1, sshd, dockerd |
| `images/check-pve/` | Dockerfile running QEMU with KVM, and the unattended Proxmox VE install |
| `src/Stages/Dev.ts`, `src/Stages/Check.ts` | Bring a stage up and down; tests use them as fixtures |
| `src/Ssh/` | `CertificateAuthority` service and the SSH transport (OpenSSH client) |
| `src/Proxmox/` | `Lxc` resource; live on `@distilled.cloud/proxmox`, local on a dev guest container |
| `src/Host/` | `File`, `Package`, `Service`, `Command` resources over the SSH transport |
| `test/<Area>/*.test.ts` | Tests that create real guests and destroy them in `afterAll` |

**Dev guest:** a privileged container on its own Docker network, `dns_search: ["."]`, no published ports. sshd
accepts only certificates from `CertificateAuthority` (`TrustedUserCAKeys`), presents a host certificate
(`HostCertificate`), no passwords, no `authorized_keys`. dockerd runs inside, for the Docker-over-SSH tests.

**Check stage:** Proxmox VE 9.3 (the ISO and SHA-256 infra-as-script's `inventory/hosts.yml` pins), installed
unattended once into a cached volume; a memory snapshot after boot; each run resumes it on a throwaway overlay and
publishes the API on a random localhost port. Nothing in it reaches the lab: no lab DNS, no ACME.

**`CertificateAuthority`:** signs user keys (logins) and host keys. Local implementation: `ssh-keygen` with a CA
key made per run in a temporary directory. The OpenBao implementation comes with the live phases.

**SSH transport:** the OpenSSH client (certificates, agents and YubiKeys work as for a person), one
`ControlMaster` connection per host, `known_hosts` with one `@cert-authority` line, never accept-on-first-use.

**`Proxmox.Lxc`:** props follow infra-as-script's guest entries (node, vmid, hostname, template, cores, memory,
disk, address, gateway, bridge, unprivileged, features). A change that needs replacement fails the plan with a
typed error; existing guests are taken over only with `--adopt`; resources are kept on stack removal unless the
removal policy says destroy.

**Docker over SSH:** Alchemy's `Docker.Context` with `host=ssh://root@<guest>`, using the SSH transport's
certificate and `known_hosts`.
