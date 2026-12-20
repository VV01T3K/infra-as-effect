# Switch-over from infra-as-script (one time)

What moves the lab's data and secrets from infra-as-script's layout to this repo's, once, at phase 4 of
[docs/plan.md](../docs/plan.md). Nothing in `src/` changes for it: the components stay as they are, and each step
here brings the old data to them.

When the switch-over is done and verified, delete this folder, `test/migration/` and `migration` in `tsconfig.json`'s
`include` (Git keeps them).

## Steps

Each is run by the owner, against the live lab, in this order within the switch-over.

1. **Forgejo's secrets**, before the new Forgejo's first deploy: copies `forgejo_secret_key`,
   `forgejo_internal_token`, `forgejo_jwt_secret` and `forgejo_admin_password` in `kv/services/forgejo` to the names
   the new Forgejo reads (`secretKey`, `internalToken`, `jwtSecret`, `adminPassword`), keeping the old ones. Without
   it the deploy makes a new `SECRET_KEY` and loses what Forgejo encrypted with it (second factors, mirror
   credentials, webhook secrets). The deploy then adopts the secret.

   ```sh
   BAO_ADDR=https://<openbao> BAO_TOKEN=<a token that may read and write kv/services/forgejo> \
     bun migration/main.ts forgejo-secrets kv/services/forgejo
   ```

   Running it again changes nothing; a new name that already holds another value fails, nothing written.
   Test: `test/migration/Forgejo.test.ts`.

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
