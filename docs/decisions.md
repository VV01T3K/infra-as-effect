# Decisions

What was decided and why. Newest first within each section. Change one only with the owner's agreement, and
record the new reason here.

## Repository

- **The GitHub mirror is public** (2026-12-22, owner; replaces "GitHub gets a private mirror; a public package later",
  2026-12-07). Forgejo stays the source, its CI and its runners. The earlier decision kept this repository's history
  private because its stacks name the lab's hosts, addresses and layout. Those are public now, with the machines' SSH
  host public keys and Proxmox CA certificates; none of them grants access. No secret is in the history: gitleaks over
  all of it finds only the sample key in the CrowdSec plugin's upstream manifest. So every commit is written for
  publication: no secrets, and nothing that would help someone get in.

## Access and secrets

- **No sops: the bootstrap secrets are in the owner's password manager** (2026-12-22, owner). What a build from nothing
  needs before OpenBao answers: OpenBao's seal key, root token and recovery key, restic's password, the state's
  passphrase, and the router's login. The owner gives them to that run; everything else is in OpenBao.
  Losing the password manager and zoltan together loses the backups too, so a printed copy is advised.
- **An everyday deploy needs only a login to OpenBao** (2026-12-23; `bun stacks/deploy.ts`). No YubiKey and nothing
  pasted in: CI logs in with its job's own token (role `ci-deploy`: this repository's `main`, on the guest `deploy`,
  one hour), and OpenBao signs the SSH logins. Each run makes its own token for a Proxmox machine's API over SSH and removes
  it. The state's passphrase, restic's password and the seal key come from `kv/services/deploy`, where
  the bootstrap run saves them at its end. That gives a deploy nothing new: it is root on zoltan already, where the seal
  key and OpenBao's data are. It doesn't replace the password manager either: a build from nothing has no OpenBao to
  read them from. The router is not part of it: its login is the owner's (`docs/plan.md`, "Open questions").
- **Post-quantum key exchange, required where both ends are ours** (2026-12-22, owner). Traffic recorded today could be
  decrypted once a quantum computer exists, so what matters now is how keys are agreed.
  - Required, no fallback: SSH from the stacks, to the guests and from restic (`postQuantumKex`: ML-KEM with X25519,
    the standard every OpenSSH here has), zoltan's Traefik to the apps' proxy on mantis, and the Cloudflare tunnel
    (`--post-quantum`, over QUIC). Since cloudflared 2026.12.2 that flag also turns on Cloudflare's beta of
    ML-DSA certificates, so every start needs `api.cftunnel.com`. Kept knowing that (2026-12-22, owner). If the beta
    keeps the tunnel down, drop the flag and keep QUIC: it still offers X25519MLKEM768 first, but accepts a classical
    P-256.
  - Used by default, measured 2026-12-22 (X25519MLKEM768): Traefik, Proxmox VE's API, the router's API and Bun's
    `fetch`. Traefik still takes a classical exchange, for older browsers and devices.
  - Tailscale: between devices from 1.106 on both ends, and an older one falls back. Its control plane is classical.
  - Data at rest needs nothing: restic, OpenBao and the state use AES-256.
  - Not yet: Technitium's web API, which only the lab's network reaches (its image has OpenSSL 3.0; 3.5 is the first
    with ML-KEM).
  - Signatures (logins and certificates) stay classical for now: forging one needs the quantum computer at the time of
    the login, so nothing recorded today is at risk. They are next, though: Cloudflare moved its own target for them
    from 2029 to 2027 (https://blog.cloudflare.com/project-quantum-leap/). What each waits for, on 2026-12-22:
    - SSH: OpenSSH 10.6 on both ends, for `ssh-mldsa44-ed25519`. Guests get it with Alpine 3.25 or Debian 13's
      backports. The Proxmox machines get it from the backports after the switch-over (owner), so the way into them
      doesn't change right before it. OpenBao 2.7.4 can't make such a CA key, but signs with an imported one (tried
      2026-12-22: an Alpine 3.25 sshd took the login). Until then login certificates last hours.
    - Public names: Cloudflare gives sites behind it post-quantum certificates (Merkle Tree Certificates) from 2027 by
      itself. Traefik's own come from Let's Encrypt, when it issues them.
    - The YubiKeys: their keys are classical, and new firmware can't be put on one.
- **The first build signs with a temporary SSH CA, then OpenBao's takes over** (2026-12-20, owner; "Bootstrap").
  OpenBao's SSH engines run on zoltan, which has to be reached over SSH before OpenBao exists. So one run
  (`Lab.bootstrap`, started with `bun stacks/bootstrap.ts`) makes a CA of its own, deleted when it ends, and builds with
  it the guests, restic, and OpenBao with its data from its newest backup. Then it makes OpenBao's SSH CAs and signs
  every guest again: each guest and machine then trusts only OpenBao's CA. After it, everyday deploys log in through
  OpenBao, with no YubiKey. The restore drill builds the lab with the same function (`bun run lab:check`), so the run
  is tested before it is needed.
  It asks for these, all from the owner's password manager: the state's passphrase, restic's password,
  OpenBao's seal key and its root token. Everything else it makes for itself and removes: a token for each Proxmox
  machine's API (over SSH, three hours at most), and a deploy token of OpenBao, which it reaches through an SSH
  tunnel, as Traefik isn't up yet.
  A run that stopped is started again: what is done stays, and guests that trust the lost CA are put right through
  their Proxmox machine (`pct exec`, over the machine's own trusted SSH, as every guest's first setup). Rejected:
  signing with the old OpenBao during the side-by-side rebuild, which ties the new lab's first build to the old one.
  The Proxmox machines the same way (2026-12-21, owner): the stacks log in to them only with certificates. In a
  build from nothing (the switch-over, or after OpenBao is lost) the run prints one command, which the owner runs with
  a YubiKey: `Lab.trustScript` on each machine, so it trusts that run's temporary CA. The run waits for it, and moves
  the machines to OpenBao's CA at its end (`Lab.MachineTrust`, adopting the same file). The CA is a `cert-authority` line in root's
  `authorized_keys2`, not sshd's `TrustedUserCAKeys` (2026-12-22): sshd takes one value of that and one list of
  principals, and infra-as-script sets both for its own CI, so a second drop-in refused the old CI's certificates and
  ours too (`test/migration/MachineTrust.test.ts`). The YubiKey keys in `authorized_keys` stay as the owner's way in.
  Rejected: the stacks logging in with a plain key, the fleet key from
  sops (a key that never expires, and no sops) or the owner's YubiKey (a touch on every run); a bootstrap CA kept in
  sops (no sops).
  DNS the same way: the first build gives new guests a public resolver (1.1.1.1), which they need only to install
  packages (deploys reach guests by address, images come over SSH); once the new Technitium answers, a deploy points
  them at it. With `liveDns` (`Proxmox.LxcDns`), that reaches a running guest at once, without the restart a DNS
  change otherwise takes; without it a guest behaves as before. Never both at once: Alpine asks every server it has,
  so a public one next to Technitium would answer lab names with public addresses and skip the blocklists.
- **Alchemy's Docker provider is patched to log environment names, not values** (2026-12-07, owner). Its run log
  (`.alchemy/log`) records every deploy at Debug, and the provider logged each container inspect (`Config.Env`) and
  put swarm `--env NAME=VALUE` arguments in its errors, so secrets passed as environment variables landed there.
  `patches/@alchemy.run%2Fdocker@*.patch` (`bun patch`, applied on install) writes `NAME=<redacted>` instead
  (`test/providers/Docker/Environment.test.ts`). An Alchemy upgrade makes the patch again; drop it once Alchemy
  stops logging environment values. The patch also removes containers with `docker container rm --volumes`
  (2026-12-17): without it every delete or replace of a container whose image declares a `VOLUME` (Forgejo and its
  runner) left an anonymous volume behind; named volumes are never touched. And it compares a stopped or restarting
  container's fixed address by its reservation (2026-12-20, Tests).
- **Services take their secrets as files, never as environment variables** (2026-12-07, owner; replaces "as
  environment variables" of 2026-12-05). Docker recommends files for secrets because they avoid accidental leaks:
  an environment shows in `docker inspect`, passes to every child process and lands in debug dumps (Alchemy's run
  log records each container's inspect, `Config.Env` included). Files don't protect against a compromised container
  or root on the host: either can read them. Each secret is mounted read only at `/run/secrets/<name>`, Compose's
  convention, from a folder on the target only root may enter (`secretFiles` in `src/Target.ts`), and the app is
  pointed at it by its `*_FILE` variable or file option. An env file doesn't count: Docker turns it into the same
  environment.
- **Deploys run by themselves; only losing what can't be made again stops one** (2026-12-23, owner: no approval and no
  YubiKey for each change). Alchemy's removal policy `protect` is the default of guests, OpenBao's engines, CAs and
  made secrets, Git repositories, the router's networks, and data (`Data.volume`, `Data.directory`). A plan that would
  delete or replace one is refused whole, before anything changes, also one started by hand. Everything else, which
  the code makes again, is replaced and removed freely; so are restarts of guests and services.
  - On purpose, it takes two merges: the first puts `RemovalPolicy.destroy()` (or `retain()`, to leave it where it is)
    on it, the second makes the change.
  - The live stacks set no policy of their own. A stack-wide `retain`, which three had, also keeps the old container
    of every replaced one: running beside the new one, on the same data (found 2026-12-23,
    `test/Backups/Protection.test.ts`).
  - A new kind that holds what can't be made again sets `defaultRemovalPolicy: "protect"`.
  - Rejected: a checker of our own between plan and apply, with a flag to allow a change (Alchemy has this, and holds
    whoever starts the deploy to it).
- **A nightly check says when the lab stops being as the code has it** (2026-12-23, owner; `bun stacks/drift.ts`). It
  is Alchemy's own deploy with `--detect-drift` and nobody to approve it, on every stack: it changes nothing and fails
  if anything would change. `--repair` puts back what differs.
  - It takes both of Alchemy's comparisons. The state against the lab (`alchemy drift`) sees Docker containers and
    Cloudflare; but it compares only what a resource returns, so it misses, say, an OpenBao policy's rules. A plan
    sees those, as our own providers compare every setting with the real one.
  - The lab drill fails if a fresh build counts as changed, or a change by hand doesn't.
  - Neither sees what no stack makes: a container or a file added by hand.
- **Every push to `main` deploys the lab from CI, and a second runner deploys the deploy runner** (2026-12-23; the
  workflows `deploy` and `drift`). A deploy that replaces the runner it runs on stops itself. So the runner `deploy`
  deploys every stack but its own (`stacks/runner.ts`), and then the runner `standby`, beside it on the same guest,
  deploys that one. A runner version that doesn't work breaks the standby one first, while `deploy` can still put it
  right.
  - Runs wait for each other, none is cancelled, and each deploys all of `main` as it is when it starts.
  - A deploy that restarts the guest `deploy`, zoltan, OpenBao or the state's database stops midway and fails: start
    it again, by hand. While zoltan is down, nothing deploys from CI. The laptop deploys too (`bun stacks/deploy.ts`).
  - Jobs have no Docker of their own. Images are pulled and built in the guest `deploy`'s, over SSH with the deploy's
    certificate (`DOCKER_HOST`), and removed there after the copy. Rejected: the guest's Docker socket in the jobs,
    which would give root on it to a job of any branch.
  - Forgejo itself reports a failed run to Discord (`Forgejo.Webhook`), so there is none of our code that could fail
    with the run. In Slack's format, which Discord takes: the API makes Forgejo's own Discord type unusable (17.0.4).
- **The deploy runner takes jobs from any branch of its repository** (2026-12-05, owner; as infra-as-script's of
  2026-11-18). Forgejo can't limit a runner to a branch. OpenBao enforces the split: the deploy role allows only
  `refs/heads/main` from the address of the guest `deploy`, so a job on another branch is refused (400) and one on the
  check runner too (403).

- **OpenBao opens itself with a static seal key on its machine** (2026-12-12, owner; as infra-as-script's of
  2026-11-18). The key is a file in OpenBao's secret folder on zoltan, next to its data, so a restart or a rebuild from
  a backup opens without anyone. The trade-off: root on zoltan reads both the key and the data, so it reads
  everything OpenBao holds; and losing the key loses the data and every snapshot of it (its copy is a bootstrap
  secret, in the owner's password manager). Rejected: unsealing by hand after every restart (CI stops until the
  owner is at a laptop).
- **Services show each other certificates from OpenBao's own CA** (2026-12-23). Technitium's nodes, Forgejo, PDM and
  the apps' proxy on mantis serve HTTPS to other services and to deploys, not to browsers: Traefik has Let's Encrypt's
  certificates for those. Their CA is a PKI engine in OpenBao (`Access`), its key never out of it, so a restore of
  OpenBao brings it back. It issues only the names the lab lists. Each certificate lasts 52 weeks, as a guest's host
  certificate does, and a deploy renews it once less than a third is left (`OpenBao.Certificate`). Like those, nothing
  renews it if no deploy runs for that long. The keys are in the deploys' state, sealed. Rejected: Let's Encrypt for
  them (each service would need Cloudflare's token or a copy from Traefik), and self-signed ones made on each guest, as
  infra-as-script has (trusted by reading them from the guest).
- **OpenBao's backup logs in only from inside its container** (2026-12-12). The nightly dump takes a raft snapshot
  with an AppRole role that has no secret ID but takes logins, and its tokens, only from 127.0.0.1, which only a
  process in OpenBao's own container has: `docker exec` there is root on zoltan, which holds the seal key and the
  data already. Its token reads snapshots only. No secret for the backup is kept anywhere. OpenBao is initialised
  outside the stacks (`initialize`, from its machine), as it comes up alone: its root token and recovery key are
  bootstrap secrets.

- **Deploys keep their state in PostgreSQL on zoltan** (2026-12-23, owner: in the lab, not on Cloudflare; replaces
  "Alchemy's S3 bucket store on Cloudflare R2", 2026-12-03). Alchemy's own Postgres store replaces our bucket store: a
  lock per stack stops two deploys at once, and secrets are sealed with the passphrase before they leave the deploy.
  - On zoltan, beside OpenBao: every deploy needs OpenBao already, so this adds no machine that must be up. While zoltan
    is down, nothing deploys; the lab itself runs on.
  - It has no port and no password. It listens on a socket for the guest's root alone, and a deploy forwards that socket
    through the SSH login it has anyway (`State.connection`).
  - Alpine's package, not a container like the other services: a deploy that replaced the container would cut off the
    state it is writing. The guest updates it. A deploy that does lose it midway (its settings changed, or zoltan
    restarted) fails, and is run again.
  - The bootstrap run builds the database, so its own state is in `.alchemy` on the computer it runs on, sealed, and
    moves at its end (`State.moveFromLocal`).
  - Losing it is not losing the lab. Either restore the nightly dump (job `state-data` on zoltan) as root there,
    `pg_restore --clean --if-exists --exit-on-error -d alchemy alchemy.pgdump`, or deploy with `--adopt`, which takes over
    what is there and makes new keys where the state held the only copy. A rebuilt lab uses the second, as the restore
    drill does: the dump describes guests that are gone.
  - Rejected: the owner's VPS, outside the lab (owner: in the lab, at least for now); an S3 server in the lab, which
    would keep our own store and its 600 lines.

## Providers

- **An image is known by its digest or its files, not by this computer's copy** (2026-12-23). The laptop and CI both
  deploy, each with its own Docker. Alchemy's `RemoteImage` and `Image` compare with the local engine, so the first
  deploy from another computer would have loaded every image again and replaced every container. `LoadedImage` takes the
  pinned reference or the build directory itself, and needs a Docker here only to load a new one.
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
- **Credentials from outside the stack come from a lazy `Credentials` service** (2026-12-06). Cloudflare,
  OpenBao, Tailscale, Technitium and UniFi each take a `Credentials` service whose value is an effect, run only when a
  call needs it (`yield* yield* Credentials`), as Alchemy's packages and Distilled's SDKs (Proxmox) do: building the providers
  never reads them, and a stack that never calls one (UniFi's local mode) gives it `Effect.die`. Forgejo's
  administrator is made by the stack's own Forgejo, so it stays a prop of every Forgejo resource, which orders each
  after the Forgejo it names.
- **interloper logs in to Tailscale with a key made for that login** (2026-12-27, owner: an OAuth client rather than an
  auth key). Tailscale's auth keys last 90 days at most, so a rebuild after that would need the owner first; an OAuth
  client's secret doesn't expire. The secret stays in OpenBao: the deploy asks Tailscale for a key, for one login within
  ten minutes, only when the node isn't logged in. Not: `tailscale up` with the secret itself, which would leave on
  interloper, the machine reached from outside, a secret that adds nodes with its tag.
- **Distilled calls retry with Alchemy's `DeployRetry.policy`** (2026-12-06), on every SDK that has a
  `Retry` service (Cloudflare, Forgejo, Tailscale, UniFi). UniFi's leaves out a refused certificate pin, refused again
  on every attempt, and never retries a create (owner): router objects carry no tags, so a create sent again after its answer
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
  probes it, a renamed guest's old id is not used again. After a failed or interrupted destroy, a `deleting` row
  recovers as a create; Alchemy kept its old attributes without rechecking adoption, so a different guest that took
  the vmid meanwhile was treated as ours. Fixed in the provider (2026-12-20, owner): that create hands over the
  guest it was removing, which carried the tag, so a guest at the vmid without it is refused
  (`test/providers/Proxmox/scenarios.ts`, `forbidden`). Not in the engine: rechecking adoption there also refuses
  UniFi's own objects, which carry no tag and are known only by the state's id.

## Proxy

- **CrowdSec's bouncer runs in two modes** (phase 3). Public routes fail closed and LAN routes fail open, so an
  outage of CrowdSec doesn't lock the owner out. The plugin's stream mode keeps CrowdSec's health in one flag for the
  whole Traefik process (v1.8.2 `bouncer.go`), so it can't do both. Public routes use mode `none` (ask at every
  request, refuse when CrowdSec can't answer); LAN routes use `live` (let through when it can't, clean answers cached
  for `decisionCacheSeconds`). Only `none` never reads that shared cache, so a client let in on a LAN route is never
  let in on a public one from it. Drop when the plugin keeps stream state per middleware.
## DNS

- **The lab's names come from the inventory** (2026-12-20, owner). `Dns.LabDns` writes each host at its address
  and each route at the proxy (LAN routes in the LAN zone, public ones in the public domain's forwarder zone, so the
  lab's devices reach the proxy directly), and removes what the inventory no longer has. No records by hand and no
  wildcard, so a name works only once its route exists. The old server's records are compared once at the
  switch-over, to catch any it has that the inventory lacks. Rejected: importing the old server's settings, which
  would carry records nobody declared.

## Platform

- **Apps' backups are declared in the lab, taken while the app runs** (2026-12-20, owner). The lab's inventory says,
  per app container, the dump to run in it, the folder the dump writes, and the command that loads a restore
  (`Restic.AppJob`, `Restic.restoreApp`); each is an ordinary backup job, `app-<name>`. The app's repository says
  nothing about backups; whether apps need to choose more themselves is left for later. Rejected: pausing the app to
  copy its volumes (as Forgejo's backup does), since apps must not stop for it; and a nightly job that finds apps
  by their labels, which silently skips an app whose container is down, where a declared job fails and alerts.

## Forgejo

- **Only `Forgejo.Instance` waits for Forgejo** (2026-12-06, owner). Its `reconcile` polls the health
  check, and again for each new container (`revision`). The other resources take a connection that depends on it and
  fail when Forgejo doesn't answer, after only the client's deploy retries (some 20 seconds), so a Forgejo that went
  down mid-deploy fails the deploy instead of holding every resource for minutes. Plans and deletes don't wait either.
- **Forgejo's backup is its data volume as a tar, taken while its container is paused** (phase 3 step 9). The SQLite
  database and the repositories are then one moment, as after a power cut, which SQLite recovers from; a restore
  unpacks the tar into an empty volume before Forgejo starts. The pause lasts as long as the copy, seconds in a
  one-person lab. Rejected: `forgejo dump` (its database comes back only by importing SQL, a second restore path).

## Tests

- **Check-stage package installs go through a local allowlisted Squid mirror over QEMU `guestfwd`** (2026-12-13).
  With `restrict=on` and no mirror, `apt-get update` waited on DNS retries for up to 240 s. QEMU keeps `restrict=on`
  and forwards only `10.0.2.250:3128` (apt forward proxy) and `10.0.2.250:3129` (Alpine accelerator) to one shared
  Squid container per `images/check-pkg-mirror` hash, allowlisted in its `squid.conf`. It asks the
  repositories for their indices each time, unless they say how long one holds, and answers from its cache when they
  can't be reached, so an outage of theirs or ours fails no test (2026-12-25; until then it stored no index). Tailscale
  comes over `CONNECT`, which it can't cache: only `lab:check` installs that in a guest. The container, its network and its 2 GiB cache volume outlive
  runs, an exception to fixture-stack ownership (below): one Squid must own its `cache_dir` across workers and
  worktrees. Rejected: a hand-written caching proxy, pre-installed packages (weakens what `Host.Package` proves),
  failing unreachable sources fast (misses the node and uncached packages), and general outbound access.
- **A file's tests run shuffled, by a number its inputs give** (2026-12-25, owner asked for shuffling). The same inputs
  run in the same order, so a red run stays red and can be had again; every change and every round of `--times` tries
  another. Rejected: another order in every run, which would make a plain check fail over what no change caused.
- **At most a quarter of the computer's CPUs' worth of check stages run at once** (2026-12-17, owner). Each VM has 4
  CPUs; `bun run verify` takes one of nproc/4 flock slots before it starts a file that uses the stage, counting every
  checkout, and holds it while the file runs (since 2026-12-25; before, the fixture took it inside the test's
  time limit). A VM starved of CPU held Proxmox VE's local-lvm lock for 1–1.5 s per volume (0.1 s unstarved), and a guest create waiting on it gives up after a fixed 10 s (`Lxc.check.mounts`). A full check
  overlaps 3 stages, so on this 16-CPU computer the cap never made one wait (tests 146–166 s, main 154–172 s); it
  binds when checkouts' runs overlap. The check-pve snapshot also has the thin pool's tpool device made, so no stage's
  first volume runs `thin_check` under that lock. Measured and not taken: 2 CPUs per VM with no cap (162 and 166 s). It
  still timed out once in a full check (2026-12-20, three creates at once), so the provider now takes the lock's turn
  itself (2026-12-20, owner): one create, configuration change, resize or delete at a time per machine
  (`storageTurns` in `src/providers/Proxmox/Live.ts`), waiting without a limit. That also holds for production,
  where a deploy may create several guests on one machine.
- **Check-stage VMs share guest RAM copy-on-write via `memory-backend-file` (`MAP_PRIVATE`)** (2026-12-12). With
  `mapped-ram`, every resumed Proxmox VE VM read ~2.8 GiB into private memory, so 3–5 concurrent check-stage files
  thrashed swap and timed out. The first boot's RAM is saved to `/cache/ram` (with `x-ignore-shared`, device state
  alone in `/cache/state`), and each resume maps it `share=off,readonly=on`: clean pages stay shared once in the host
  page cache and each VM allocates only what it writes. On a cold page cache a resume faults in ~1.6 GiB; since
  Docker's data moved off VDO onto the SSD it answers in about 2 s (2026-12-17). `Check.stage` waits for the
  node's SSH before it samples host UTC and steps the clock, then for `/api2/json/version`, with no limit of its own. Rejected: pre-reading `/cache/ram` on the host (19 s, and it
  slowed Docker 10× under memory pressure), one Proxmox VE VM shared across test files (couples tests through tokens,
  the SSH CA and leftover guests), and `free-page-reporting` (fails on a read-only backing file).
- **A test file runs alone in a process and a sandbox, and only when its inputs changed** (2026-12-25, owner: predictable,
  no false reds, trusted, less compute; replaces `bun test --parallel=8` with recorded times and `test:changed`).
  - A third of 309 recorded failures were false: limits too short under load, "started" taken for "ready", shared
    names, and Bun killing a worker's other processes when one test timed out. A process per file ends the last.
  - A file's inputs are traced from its imports. The sandbox shows only those, so a missed one fails loudly instead of
    leaving an old pass standing. Of the last 45 commits, the average one touched 41% of the tests' time.
  - A failure stays red. It runs once more, alone, only to tell a broken change from a test that isn't deterministic.
    Rejected: retries that turn a run green, which hide exactly the failures worth finding.
  - Files run longest first, eight at a time over all checkouts of the computer.
  - A pass stands 7 days, for what no input shows: the internet's packages and the computer.
  - Rejected: Bazel or Nix for the same (a second build system and its files for one command), and passes shared
    between computers (anyone who can write them can make a red check green).
- **Faults in `test/mutants/` prove that the tests of guards catch something** (2026-12-25). An audit found 25 guards
  that could be removed with every test still green. Chosen by hand; rejected: generated mutants (Stryker), thousands
  of runs at seconds to minutes each here.
- **Images build once per content** (2026-12-12): `src/lib/DockerImage.ts` caches local builds by content hash with a file
  lock (`~/.cache/infra-as-effect/locks`). Alpine and Debian dev guests get 2 CPUs and 1024 MB instead of all of them.
- **One full check per Docker engine at a time** (2026-12-07, owner). A full `bun run check` takes about 6.6 GB and
  a load of 25 on the development laptop. Two at once passed (2026-12-17), at about 258 s each with 5 GB free;
  three is too many. Agents sharing a computer run at most one focused test file each while another check runs.
  Potluck keeps to it (2026-12-23, owner; `AGENTS.md`): one round at a time on the computer, the drill's included, and
  commits that wait share the next. A check started straight with `bun` is not in its queue.
- **The whole lab is built in the check stage by its own command** (phase 3 step 9). `bun run lab:check` builds it
  from nothing (`test/Lab/`, files named `*.lab.test.ts`); `bun run verify` runs those only by name. The VM takes 8 GiB and every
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
  Of the DNS servers only the cluster's primary is restored; the other's volume is emptied and it joins again, taking
  everything from the primary. The two backups are of different moments, and a secondary copies a zone only when the
  primary's serial is higher: restored side by side they can hold different contents under one serial for good, and
  after a renewed certificate the secondary then refuses the primary, so it can't even leave (reproduced 2026-12-23).
  Both servers keep their backup: the secondary's is for the day the primary's is lost.
- **The check stage hosts guests as the lab does, with no way out** (2026-12-07; phase 3 step 9). Packages come
  only from the allowlisted Squid mirror above. The node's SSH takes a key made at build time, used only to step the
  clock and make it trust the run's `CertificateAuthority`; guests are reached through the node (`ProxyJump`) and
  their ports through ports of the stage container (QEMU's `hostfwd_add`). The stage container has a network of its own outside Docker's
  pools: QEMU hands a forwarded connection on from this computer's address on that network, and a guest's Docker engine
  holds the default pools, so an answer to 172.17.0.1 stayed in the guest. Right after resuming (before the first API
  call), the stage steps the VM's clock to host UTC and restarts chrony: the resumed clock lags the snapshot's age until
  stepped (230 s seen), so certificates signed now would not be valid yet and a later chrony step would expire
  pveproxy's socket timeout mid-request. cloudflared dials an edge
  that answers nothing (`edge`): looking Cloudflare's edge up fails in the stage, and then it exits and Docker restarts
  it again and again. A stand-in resolver the lab's DNS forwards to doesn't do: Technitium validates DNSSEC and no
  stand-in proves an answer unsigned. `@alchemy.run/docker` read a container with a fixed address between restarts as
  off its networks (Docker reports no address then), planned an update and failed on `network disconnect`, so a
  container that crash-loops blocked every deploy of its stack; the patch below reads its reserved address instead
  (2026-12-20, owner; `test/providers/Docker/Restarting.test.ts`). Rejected: giving the VM general outbound access, or a proxy in the container for
  forwarded ports (another process per port).
- **Fixture networks take a /27 of 172.16.0.0/16** (2026-12-06). Docker's default pools hold about 30 networks on an
  engine, in /16 and /20 blocks, and two runs' fixtures on one engine need more at once. 172.16.0.0/16 is outside
  those pools and unused by the lab. A stack starts at a slot hashed from the run's id and its name and takes
  the next one while Docker answers that another network holds it (`test/fixtures/Stack.ts`).
- **Fixtures' containers and networks are owned by Alchemy state** (2026-12-06, owner). Each fixture is a
  named stack in its run's lane (`test/fixtures/Stack.ts`), an id drawn for each file's run that every Docker name
  carries (since 2026-12-25; before, one per checkout). Whatever still carries it after a passing test fails that test. The
  next run removes what a killed run's lane left; a lock the run holds tells which lanes are alive. Only temporary
  directories still name their process (`src/lib/Owner.ts`).
  Provider tests keep `test.provider`'s in-memory state: what they make is the subject, not a fixture. The local
  Proxmox suite empties its own node, which no other run uses, before and after it runs.
- **Tests inject faults from test code** (2026-12-06, owner): a refusing wrapper around the local Proxmox
  node (`Lxc.dev.test.ts`) and around the in-memory UniFi router (`test/providers/UniFi/Refusing.ts`), never a knob in
  `src`.
