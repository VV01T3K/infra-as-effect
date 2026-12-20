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
   Test: `test/migration/ForgejoSecrets.test.ts`.
