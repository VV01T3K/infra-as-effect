// OpenBao.GeneratedSecret: random values a service needs, kept in a kv-v2 engine and handed on as `Redacted`.
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { OpenBaoClient } from "./Client.ts";
import { InvalidOpenBaoProps, OpenBaoUnexpectedResponse } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { checkName } from "./Role.ts";

export interface GeneratedSecretProps {
  /** The kv-v2 engine's path, without slashes around it, e.g. `kv`. Changing it replaces the secret. */
  mount: string;
  /** The secret's path in the engine, e.g. `services/forgejo`. Changing it replaces the secret. */
  path: string;
  /**
   * The values it holds, by key, and how each is made when it is missing. A value that is there is kept, whoever
   * wrote it; keys not listed are left alone.
   */
  keys: Readonly<Record<string, GeneratedValue>>;
}

/** How a missing value is made: random bytes, written as text. */
export interface GeneratedValue {
  /** @default 32 */
  readonly bytes?: number;
  /** @default "hex" */
  readonly encoding?: "hex" | "base64url";
}

export interface GeneratedSecretAttributes {
  mount: string;
  path: string;
  /** The version OpenBao holds, as last read or written. */
  version: number;
  /** Every listed key's value. */
  values: Record<string, Redacted.Redacted>;
}

/**
 * A secret of random values in a kv-v2 engine. Each deploy reads it, makes the listed values that are missing and
 * writes them as a new version (check-and-set, so a value someone wrote meanwhile is never overwritten), and hands
 * on the values OpenBao holds: one changed in OpenBao by hand reaches what uses it at the next deploy. Removing the
 * resource deletes the secret with every version, keys it does not list included.
 *
 * A secret that exists before its first deploy is taken over only with `adopt(true)` or `--adopt`; its values are
 * kept.
 *
 * @example
 * ```typescript
 * const secrets = yield* OpenBao.GeneratedSecret("forgejo-secrets", {
 *   mount: "kv",
 *   path: "services/forgejo",
 *   keys: { secretKey: {}, jwtSecret: { encoding: "base64url" } },
 * });
 * // secrets.values.secretKey: a Redacted
 * ```
 */
export interface GeneratedSecret extends Resource<
  "OpenBao.GeneratedSecret",
  GeneratedSecretProps,
  GeneratedSecretAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const GeneratedSecret = Resource<GeneratedSecret>("OpenBao.GeneratedSecret");

const resourceType = "OpenBao.GeneratedSecret";

const invalid = (prop: string, message: string) =>
  Effect.fail(InvalidOpenBaoProps.make({ resourceType, prop, message }));

const validKey = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The secret's identity and what it holds, or the prop that cannot be applied. */
const desired = Effect.fnUntraced(function* (props: GeneratedSecretProps) {
  const mount = yield* checkName({ resourceType, prop: "mount", value: props.mount, mount: true });
  const path = yield* checkName({ resourceType, prop: "path", value: props.path, mount: true });
  const keys = Record.keys(props.keys);
  if (!Arr.isReadonlyArrayNonEmpty(keys)) return yield* invalid("keys", "list at least one key");
  for (const key of keys) {
    if (!validKey.test(key))
      return yield* invalid("keys", `"${key}" is not a key (letters, digits, . _ -)`);
    const bytes = props.keys[key]?.bytes ?? 32;
    if (!Number.isInteger(bytes) || bytes < 16 || bytes > 128) {
      return yield* invalid(`keys.${key}.bytes`, `${bytes} is not a whole number from 16 to 128`);
    }
  }
  return { mount, path, keys, values: props.keys };
});

/** What `<mount>/data/<path>` answers: the latest version's values and its number. */
const Stored = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.String).pipe(Schema.NullOr),
  metadata: Schema.Struct({ version: Schema.Int }),
});

interface Observed {
  readonly version: number;
  readonly data: Readonly<Record<string, string>>;
}

const noun = (mount: string, path: string) => `secret ${mount}/${path}`;

/** The listed keys that have no value. */
const missing = (keys: ReadonlyArray<string>, observed: Observed | undefined) =>
  Arr.filter(keys, (key) => (observed?.data[key] ?? "") === "");

const attributesOf = (
  want: { readonly mount: string; readonly path: string; readonly keys: ReadonlyArray<string> },
  observed: Observed,
): GeneratedSecretAttributes => ({
  mount: want.mount,
  path: want.path,
  version: observed.version,
  values: Record.fromEntries(
    Arr.map(want.keys, (key) => [key, Redacted.make(observed.data[key] ?? "")] as const),
  ),
});

export const GeneratedSecretProvider = Provider.effect(
  GeneratedSecret,
  Effect.gen(function* () {
    const bao = yield* OpenBaoClient;

    /** The latest version, or `undefined` if there is none (never written, or deleted). */
    const observe = Effect.fnUntraced(function* (mount: string, path: string) {
      const found = yield* bao.read(
        `${mount}/data/${path}`,
        `reading ${noun(mount, path)}`,
        Stored,
      );
      if (found === undefined || found.data === null) return undefined;
      const observed: Observed = { version: found.metadata.version, data: found.data };
      return observed;
    });

    return GeneratedSecret.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["mount", "path"],

      read: Effect.fn(function* ({ olds, output }) {
        const mount = output?.mount ?? olds.mount;
        const path = output?.path ?? olds.path;
        // A refused read fails here: a secret the token may not read is not missing.
        const observed = yield* observe(mount, path);
        if (observed === undefined) return undefined;
        const attributes = attributesOf({ mount, path, keys: Record.keys(olds.keys) }, observed);
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desired(news);
        if (
          want.mount !== (output?.mount ?? olds.mount) ||
          want.path !== (output?.path ?? olds.path)
        ) {
          return { action: "replace" } as const;
        }
        const observed = yield* observe(want.mount, want.path);
        if (observed === undefined || missing(want.keys, observed).length > 0) {
          return { action: "update", stables: ["mount", "path"] } as const;
        }
        // A value changed in OpenBao, or a key added to or removed from the list: the values handed on change.
        const handedOn = output?.values ?? {};
        const same =
          Arr.every(want.keys, (key) =>
            Option.match(Record.get(handedOn, key), {
              onNone: () => false,
              onSome: (value) => Redacted.value(value) === observed.data[key],
            }),
          ) && Record.size(handedOn) === want.keys.length;
        return same
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: ["mount", "path"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const want = yield* desired(news);
        const observed = yield* observe(want.mount, want.path);
        const toMake = missing(want.keys, observed);
        if (toMake.length === 0 && observed !== undefined) return attributesOf(want, observed);
        const made = yield* Effect.sync(() =>
          Arr.map(toMake, (key) => {
            const spec = want.values[key];
            const bytes = SecureRandom.randomBytesUnsafe(spec?.bytes ?? 32);
            const text =
              spec?.encoding === "base64url" ? Base64Url.encode(bytes) : Hex.encode(bytes);
            return [key, text] as const;
          }),
        );
        yield* session.note(`writing ${noun(want.mount, want.path)}: ${Arr.join(toMake, ", ")}`);
        // Check-and-set on the version read (0: only if there is none), so a write in between fails this one
        // instead of being overwritten; the next deploy reads it and keeps its values.
        yield* bao.write(
          `${want.mount}/data/${want.path}`,
          `writing ${noun(want.mount, want.path)}`,
          {
            options: { cas: observed?.version ?? 0 },
            data: { ...observed?.data, ...Record.fromEntries(made) },
          },
        );
        const written = yield* observe(want.mount, want.path);
        if (written === undefined || missing(want.keys, written).length > 0) {
          return yield* OpenBaoUnexpectedResponse.make({
            operation: `writing ${noun(want.mount, want.path)}`,
            path: `${want.mount}/data/${want.path}`,
            reason: "a value is missing after it was written",
          });
        }
        return attributesOf(want, written);
      }),

      delete: Effect.fn(function* ({ output }) {
        // Every version and the metadata; OpenBao answers a delete of nothing as done.
        yield* bao.remove(
          `${output.mount}/metadata/${output.path}`,
          `deleting ${noun(output.mount, output.path)}`,
        );
      }),
    });
  }),
);
