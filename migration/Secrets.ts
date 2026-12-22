// One-time, for the switch-over (migration/README.md); deleted with this folder once it is done.
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../src/lib/Process.ts";
import { OpenBaoClient } from "../src/providers/OpenBao/Client.ts";

export class MigrationError extends Schema.TaggedError<
  MigrationError,
  { readonly brand: unique symbol }
>()("MigrationError", {
  message: Schema.String,
}) {}

const TunnelToken = Schema.fromJsonString(Schema.Struct({ a: Schema.String }));

/** The account a tunnel's token names: the token is JSON in base64, its field `a`. */
const accountOf = (token: string) =>
  Effect.fromResult(Base64.decodeString(token)).pipe(
    Effect.flatMap(Schema.decodeEffect(TunnelToken)),
    Effect.mapBoth({
      onFailure: () => MigrationError.make({ message: "cloudflared_token is no tunnel's token" }),
      onSuccess: ({ a }) => a,
    }),
  );

/** `password` as the SHA-512 crypt hash /etc/shadow holds, with a salt of its own. */
const sha512Crypt = (password: string) =>
  Process.run("openssl", ["passwd", "-6", "-stdin"], { stdin: password }).pipe(
    Effect.map(Str.trim),
  );

/** infra-as-script's values (services/common/secret-paths.yml), and where the new stacks read each. */
const copies = [
  { from: "services/forgejo", old: "forgejo_secret_key", to: "services/forgejo", now: "secretKey" },
  {
    from: "services/forgejo",
    old: "forgejo_internal_token",
    to: "services/forgejo",
    now: "internalToken",
  },
  { from: "services/forgejo", old: "forgejo_jwt_secret", to: "services/forgejo", now: "jwtSecret" },
  {
    from: "services/forgejo",
    old: "forgejo_admin_password",
    to: "services/forgejo",
    now: "adminPassword",
  },
  {
    from: "services/alerts",
    old: "discord_webhook_url",
    to: "services/alerts",
    now: "discordWebhook",
  },
  {
    from: "services/samba",
    old: "samba_wojtek_password",
    to: "services/samba",
    now: "wojtekPassword",
  },
  {
    from: "services/pdm",
    old: "pdm_root_password",
    to: "services/pdm",
    now: "rootPasswordHash",
    convert: sha512Crypt,
    // Hashed again, the same password gives another hash.
    keeps: true,
  },
  {
    from: "services/traefik",
    old: "cloudflare_api_token",
    to: "services/cloudflare",
    now: "dnsToken",
  },
  {
    from: "services/traefik",
    old: "cloudflared_token",
    to: "services/cloudflare",
    now: "accountId",
    convert: accountOf,
  },
] as const;

const Stored = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.String),
  metadata: Schema.Struct({ version: Schema.Int }),
});

/**
 * Copies what the new stacks take from infra-as-script to the names they read, in the kv-v2 engine `mount`, before their
 * first deploy. A stack that makes its secrets keeps those that are there: Forgejo's would otherwise make a new
 * SECRET_KEY and lose what it encrypted with it (second factors, mirror credentials, webhook secrets). The old keys
 * stay. A value missing, or a new name that already holds another one, fails with nothing written. Written with
 * check-and-set.
 */
export const copySecrets = Effect.fn("Migration.copySecrets")(function* (mount: string) {
  const client = yield* OpenBaoClient;
  const secrets = new Map<string, { data: Record<string, string>; readonly version: number }>();
  const secret = Effect.fnUntraced(function* (path: string) {
    const known = secrets.get(path);
    if (known !== undefined) return known;
    const at = `${mount}/data/${path}`;
    const stored = yield* client.read(at, `reading ${at}`, Stored);
    // Version 0: written only if there is none.
    const read = { data: { ...stored?.data }, version: stored?.metadata.version ?? 0 };
    secrets.set(path, read);
    return read;
  });

  const changed = new Set<string>();
  for (const copy of copies) {
    const { from, old, to, now } = copy;
    const { data: source } = yield* secret(from);
    const value = source[old];
    if (value === undefined || value === "") {
      return yield* MigrationError.make({ message: `${mount}/${from} has no ${old}` });
    }
    const target = yield* secret(to);
    const there = target.data[now];
    if (there !== undefined && "keeps" in copy) continue;
    const wanted = "convert" in copy ? yield* copy.convert(value) : value;
    if (there === wanted) continue;
    if (there !== undefined) {
      return yield* MigrationError.make({
        message: `${mount}/${to} already holds another ${now}: not overwritten`,
      });
    }
    target.data[now] = wanted;
    changed.add(to);
  }

  for (const path of changed) {
    const { data, version } = yield* secret(path);
    const at = `${mount}/data/${path}`;
    yield* client.write(at, `writing ${at}`, { options: { cas: version }, data });
  }
  return [...changed];
});
