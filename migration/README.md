# Switch-over from infra-as-script (one time)

What moves the lab's data and secrets from infra-as-script's layout to this repo's, once, at phase 4 of
[docs/plan.md](../docs/plan.md). Nothing in `src/` changes for it: the components stay as they are, and each step
here brings the old data to them.

When the switch-over is done and verified, delete this folder, `test/migration/` and `migration` in `tsconfig.json`'s
`include` (Git keeps them).

## Any time before: the DNS names

The new DNS answers only what the inventory (`src/Lab/Live.ts`) names; the old one also has a wildcard and whatever was
added by hand. This lists what the old one has and the new one won't, and only reads. Run on 2026-12-23: nothing to decide
on. Run it again if a name was added by hand since.

One terminal, in infra-as-script's checkout, holds a tunnel to its web service. It asks for the YubiKey's PIN and a touch,
then prints nothing:

```sh
mise x -- ops/scripts/with-fleet-key.sh ssh -N -L 127.0.0.1:5380:10.20.0.10:5380 root@10.1.0.2
```

Another, here, runs the comparison:

```sh
read -rsp "a token that may read OpenBao's kv/services: " BAO_TOKEN; export BAO_TOKEN
BAO_ADDR=https://<openbao> bun migration/main.ts dns
```

Names known to go are listed with why (`retired` in `migration/Dns.ts`). The rest is the owner's to decide: into the
inventory, or not needed. A name used only through the wildcard is in no record. infra-as-script's Traefik routes were
read for those (2026-12-23): `arcane`, `cliproxy`, `s3` and `s3-console` go, `komodo.wsiwiec.com` (Arcane's staging
deploys from GitHub) goes with Arcane, and `unifi` is a route of the new inventory.
Test: `test/migration/Dns.test.ts`.

## A day before: the router

`stacks/router.ts` takes the router over from infra-as-script. It changes three things, which the old lab works with too:

- DHCP hands out the new DNS addresses, 10.20.0.10 and .20, instead of .54 and .55. They are today's zoltan and engi,
  whose Technitium answers at them already. A device keeps what it was handed for up to a day: without that day, some
  would still ask the old addresses after the switch-over.
- The guests with data may reach torus's SSH, for their backups.
- CI's deploys may reach interloper's SSH.

First the old lab's last nightly drift check must be green: the router is then set as `infra/unifi/main.tf` says, which
is what `test/Lab/Router.test.ts` starts from. The logins are typed in, never on the command line:

```sh
read -rp 'user: ' UNIFI_USERNAME; read -rsp 'password: ' UNIFI_PASSWORD; read -rsp 'API key: ' UNIFI_API_KEY
read -rsp "the state's passphrase: " ALCHEMY_STATE_PASSPHRASE
export UNIFI_USERNAME UNIFI_PASSWORD UNIFI_API_KEY ALCHEMY_STATE_PASSPHRASE
alchemy deploy --stage live stacks/router.ts
```

The state's database isn't there yet, so this deploy's state is in `.alchemy` of this checkout, sealed. Run the bootstrap
run from the same checkout: it moves the state to the database with its own. Later router deploys are
`bun stacks/deploy.ts router`, with the three logins set the same way.

The plan says 14 to create and 3 adopted, nothing to delete: what is in a network is looked up only once the network is
taken over. The deploy then says what it really does: "changing network Personal", "changing network Infra", "changing
firewall policy Allow ci_ssh_from to Proxmox SSH", "creating firewall policy Allow backups to torus", and no other
"changing" or "creating network", "zone", "policy", "port" or "client".

From then on infra-as-script's drift check reports the router; its `mise run network` would set the old DNS addresses
again, which is the way back.

## Steps

Each is run by the owner, against the live lab, in this order within the switch-over.

1. **The secrets**, in the old OpenBao, before its last backup (step 3): copies what the new stacks take to the names
   they read (the list is `copies` in `migration/Secrets.ts`): Forgejo's, the Discord webhook, Samba's password, PDM's
   root password (as a hash), Cloudflare's DNS token and account. The old ones stay. Without Forgejo's, its deploy
   makes a new `SECRET_KEY` and loses what Forgejo encrypted with it (second factors, mirror credentials, webhook
   secrets).

   ```sh
   read -rsp "a token that may read and write OpenBao's kv/services: " BAO_TOKEN; export BAO_TOKEN
   BAO_ADDR=https://<openbao> bun migration/main.ts secrets
   ```

   Running it again changes nothing; a new name that already holds another value fails, nothing written.
   Test: `test/migration/Forgejo.test.ts`.

   Then one the old lab has no counterpart for, which the owner makes and adds with `bao kv patch` (`put` would drop
   the others): `apiToken` in `kv/services/cloudflare` (what for: `stacks/proxy.ts`; the bootstrap run needs it).
   Tailscale's `clientSecret` (`stacks/tailscale.ts`) can wait until step 6, in the new OpenBao.

2. **Forgejo's backup**, converted to the new Forgejo's: infra-as-script backs Forgejo up as a `forgejo dump`; the new
   Forgejo's backup and restore hold its data volume as `forgejo.tar`. The conversion follows infra-as-script's
   docs/recovery.md (the dump's `data/` as the volume, its `repos/` as `git/repositories`, its database loaded from
   `forgejo-db.sql`) and runs on the laptop (the Forgejo image has no `sqlite3`). The newest old backup, on kestrel:

   ```sh
   set -a; . /etc/infra-backup/restic.env; set +a
   restic dump latest forgejo.tar --tag forgejo | tar -xOf - ./forgejo.tar > /root/forgejo.tar
   ```

   copied to the laptop (`scp`), then converted:

   ```sh
   bun migration/main.ts forgejo-dump forgejo.tar converted/
   ```

   `converted/forgejo.tar` then goes into the new backup repository as the new Forgejo's first backup (the next step),
   so the new restore is the only restore. Both files hold Forgejo's secrets and data: delete them afterwards.
   Test: `test/migration/Forgejo.test.ts` (a real dump, made with infra-as-script's command, restored the new way).

3. **OpenBao's last backup**, on kestrel, after step 1 and before the old guests stop (their nas holds the old backups):

   ```sh
   /usr/local/sbin/infra-backup
   set -a; . /etc/infra-backup/restic.env; set +a
   mkdir -m 700 -p /root/import/openbao
   restic dump latest openbao.tar --tag openbao | tar -xf - -C /root/import/openbao
   ```

4. **The bootstrap run**: the guests, restic, OpenBao with its data, OpenBao's SSH CAs, DNS and the proxy
   (docs/decisions.md, "The first build signs with a temporary SSH CA"). It makes PDM's token on each machine anew, so
   the old PDM needs `mise run service pdm` again if the switch-over is rolled back.

   ```sh
   bun migration/bootstrap.ts
   ```

   It is `stacks/bootstrap.ts` with two steps more. Before the guests, it stops if an old guest still runs at a new
   one's address, and prints the commands that stop those. Before OpenBao's restore, it puts step 3's snapshot into the
   new repository as the first backup of the job `openbao-data`: the raft snapshot as it is (same seal key; the new
   restore reads `openbao.snap`, the file infra-as-script's backup holds). It prints one command for the owner's YubiKey,
   which unlocks the old fleet key once for both machines. A run that stopped is started again. Delete
   `/root/import` on kestrel afterwards (it holds secrets).
   Tests: `test/migration/BackupImport.test.ts` (its steps), `test/Lab/Build.lab.test.ts` (the run).

5. **Forgejo's backup into the new repository**, as its job's newest snapshot, so the new restore brings it back like
   any other. After the job is deployed on zoltan, and before the restore. The folder with step 2's `forgejo.tar` (only
   that file in it) is copied to `/root/import/forgejo-data` on zoltan, then:

   ```sh
   bun migration/main.ts backup-import forgejo-data /root/import/forgejo-data   # prints the command
   ```

   prints the command to run there as root: it backs the folder up through the job's restic wrapper, at the path and
   with the tag of the job's nightly backup, and lists the job's snapshots. A missing or empty folder fails, nothing
   written. Delete the folders afterwards (they hold secrets). Not imported: OpenTofu's state and Arcane (retired).
   Test: `test/migration/BackupImport.test.ts`.

6. **The other stacks**, in any order: `forgejo` (before step 5) and after it `runner`, `platform`, `alerts`, `samba`, `tailscale` and `pdm`,
   each `bun stacks/deploy.ts <name>` (its header says what it logs in with).

7. **CI deploys**, last, once the new Forgejo has the repository and both runners are online: a pull request that moves
   the workflows to where Forgejo starts them, with their path in `test/Lab/Workflows.test.ts` and in its first line.
   Merging it is the first deploy from CI, which should change nothing.

   ```sh
   mkdir -p .forgejo && git mv migration/workflows .forgejo/workflows
   ```

   Then start `drift` by hand, which should be green. To see that a failure reaches Discord, first add a comment
   line to `/etc/conf.d/postgresql` on zoltan; the next deploy of `core` takes it out again.

## Tests that go with it

- `test/migration/MachineTrust.test.ts`: `Lab.trustScript` on a machine with infra-as-script's sshd settings: the new
  run's certificates log in, and the old lab's CI keeps its login.
