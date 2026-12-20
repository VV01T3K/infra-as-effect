// One-time, for the switch-over (migration/README.md); deleted with this folder once it is done.
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";

/** infra-as-script's names (services/common/secret-paths.yml) and the new Forgejo's (src/Git/Forgejo.ts). */
const renamed = {
  forgejo_secret_key: "secretKey",
  forgejo_internal_token: "internalToken",
  forgejo_jwt_secret: "jwtSecret",
  forgejo_admin_password: "adminPassword",
} as const;

export class MigrationError extends Schema.TaggedError<
  MigrationError,
  { readonly brand: unique symbol }
>()("MigrationError", {
  message: Schema.String,
}) {}

const Stored = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.String),
  metadata: Schema.Struct({ version: Schema.Int }),
});

/**
 * Copies Forgejo's values in the kv-v2 secret `<mount>/<path>` to the new Forgejo's names, before its first deploy:
 * that deploy keeps a value that is there, and would otherwise make a new SECRET_KEY and lose what Forgejo encrypted
 * with it (second factors, mirror credentials, webhook secrets). The old keys stay; a new name that already holds
 * another value fails, nothing written. Written with check-and-set.
 */
export const copyForgejoSecrets = Effect.fn("Migration.copyForgejoSecrets")(function* (secret: {
  readonly mount: string;
  readonly path: string;
}) {
  const client = yield* OpenBaoClient;
  const at = `${secret.mount}/data/${secret.path}`;
  const stored = yield* client.read(at, `reading ${at}`, Stored);
  if (stored === undefined) {
    return yield* MigrationError.make({ message: `${at} holds no secret` });
  }
  const data: Record<string, string> = { ...stored.data };
  for (const [old, now] of Record.toEntries(renamed)) {
    const value = data[old];
    if (value === undefined || value === "") {
      return yield* MigrationError.make({ message: `${at} has no ${old}` });
    }
    const there = data[now];
    if (there !== undefined && there !== value) {
      return yield* MigrationError.make({
        message: `${at} already holds another ${now}: not overwritten`,
      });
    }
    data[now] = value;
  }
  return yield* client
    .write(at, `writing ${at}`, {
      options: { cas: stored.metadata.version },
      data,
    })
    .pipe(Effect.asVoid);
});
