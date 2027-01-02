<div align="center">

# infra-as-effect

A homelab as one typed program, tested in minutes before it touches real machines

[![Status: not live yet](https://img.shields.io/badge/status-not%20live%20yet-orange)](docs/plan.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

</div>

The network, two Proxmox machines, their guests, the setup inside them and the platform services, in TypeScript with
[Effect](https://effect.website) 4 and [Alchemy](https://alchemy.run). AI agents write much of the code; fast local
tests are what make that workable.

> [!NOTE]
> This is being built and tested locally. An older OpenTofu and Ansible setup still runs the lab until the switch-over,
> phase 4 of the [plan](docs/plan.md). GitHub holds a mirror; development happens on a private Forgejo.

## How it works

```mermaid
flowchart LR
    A[A change] --> D[Services in<br/>local Docker]
    A --> P[Guests on a real<br/>Proxmox VE in QEMU]
    A --> F[Cloudflare and router<br/>as local fakes]
    D --> V[All pass:<br/>review]
    P --> V
    F --> V
    V -.-> L[The lab]
```

- **About three minutes** for the full check, on a laptop. An agent sees its change fail and fixes it before review.
- **Real software where it matters.** Services run as real containers. Guests are created on a real Proxmox VE, which
  resumes from a snapshot in seconds.
- **Cloud included.** Cloudflare and the router are tested against local fakes of their APIs, so a test needs no
  account and can't break anything.
- **Mistakes that don't compile.** A route to a backend that isn't in the inventory, or a data volume without a backup
  decision, is a type error.

## How it got here

| | Approach | Trying out a change |
| --- | --- | --- |
| **1** | **By hand.** Machines and services set up one by one, nothing in code. | On the lab |
| **2** | **Infra as script**, September 2026. OpenTofu for the router and guests, Ansible for what is inside them, Arcane for the apps. | Linting and rendered templates, then mostly on the lab |
| **3** | **Infra as Effect**, December 2026. One typed program instead of three tools, written largely by AI agents under human design and review, including the providers that didn't exist yet. | The whole check, locally, in about three minutes |

## What is in it

| Folder | Contents |
| --- | --- |
| [`src/providers/`](src/providers) | Alchemy providers: Proxmox VE, UniFi, OpenBao, Technitium, Forgejo, Tailscale, Proxmox Datacenter Manager, and `Host` for files, packages, services and commands over SSH |
| [`src/`](src) | The lab's services: Traefik with CrowdSec, OpenBao, Forgejo and its runners, Technitium DNS, restic backups, Samba, Tailscale, alerts |
| [`stacks/`](stacks) | The real machines of this lab. Read it as an example |
| [`test/`](test) | Tests, mirroring `src/`, and the environments they run in |
| [`docs/`](docs) | The [plan](docs/plan.md) and the [decisions](docs/decisions.md), with the reason for each |

## Quick start

You need Docker, `/dev/kvm` (for Proxmox VE in QEMU) and [mise](https://mise.jdx.dev), which installs the pinned Bun.

```sh
git clone https://github.com/voitechy/infra-as-effect.git
cd infra-as-effect
mise install
bun install
bun run check   # format, lint, types and tests
```

The first run installs Proxmox VE into a Docker volume and takes minutes longer. Later ones run
only the tests a change affects ([docs/verification.md](docs/verification.md)). [AGENTS.md](AGENTS.md) has the layout, tooling and rules for contributors and
agents.

## License

[MIT](LICENSE), except code from others, which keeps its own license:

- `images/traefik/plugins-local/`:
  [CrowdSec's Traefik bouncer](https://github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin) and its vendored
  modules, with their license files beside them.
- `patches/` (a change to Alchemy's Docker provider) and `oxfmt.config.ts` come from
  [Alchemy](https://github.com/alchemy-run/alchemy), Apache-2.0.
