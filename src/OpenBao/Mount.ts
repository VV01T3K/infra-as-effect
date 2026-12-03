// OpenBao.SecretsMount and OpenBao.AuthMethod: a secrets engine or an auth method enabled at a path. Both live in a
// mount table (sys/mounts, sys/auth) and differ only in it and in their types, so one implementation serves both.
import { Unowned } from "alchemy/AdoptPolicy";
import { type Diff, isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OpenBaoClient } from "./Client.ts";
import { InvalidOpenBaoProps, MountTypeMismatch, OpenBaoUnexpectedResponse } from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface SecretsMountProps {
  /** Where the engine is enabled, without slashes around it, e.g. `kv` or `ssh-user`. Changing it replaces the mount. */
  path: string;
  /** `kv-v2`: secrets with versions; `ssh`: an SSH certificate authority. */
  type: "kv-v2" | "ssh";
  /** @default "" */
  description?: string;
}

export interface AuthMethodProps {
  /** Where the method is enabled, without slashes around it, e.g. `approle`. Changing it replaces it. */
  path: string;
  /** `approle`: logins for machines with a role ID and secret ID. JWT logins are `JwtAuth`'s, with their issuer. */
  type: "approle";
  /** @default "" */
  description?: string;
}

export interface MountAttributes {
  path: string;
  type: string;
  description: string;
  /** OpenBao's ID of the mount, as policies' identity templates and audit logs name it. */
  accessor: string;
}

/**
 * A secrets engine at a path. Each deploy reads it and sets its description. A path that holds an engine of
 * another type fails the deploy: changing the type would delete its secrets, so that is left to a person.
 *
 * Removing the resource keeps the engine and its secrets (removal policy `retain`), as infra-as-script did;
 * `RemovalPolicy.destroy()` disables it, which deletes everything it holds.
 *
 * @example
 * ```typescript
 * const kv = yield* OpenBao.SecretsMount("kv", { path: "kv", type: "kv-v2" });
 * ```
 */
export interface SecretsMount extends Resource<
  "OpenBao.SecretsMount",
  SecretsMountProps,
  MountAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const SecretsMount = Resource<SecretsMount>("OpenBao.SecretsMount", {
  defaultRemovalPolicy: "retain",
});

/**
 * An auth method at a path. Each deploy reads it and sets its description; a path that holds another type fails
 * the deploy. Removing the resource disables it, which deletes its roles and revokes the tokens it issued.
 *
 * @example
 * ```typescript
 * const approle = yield* OpenBao.AuthMethod("approle", { path: "approle", type: "approle" });
 * ```
 */
export interface AuthMethod extends Resource<
  "OpenBao.AuthMethod",
  AuthMethodProps,
  MountAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const AuthMethod = Resource<AuthMethod>("OpenBao.AuthMethod");

/** A mount table entry, as `sys/mounts/<path>` and `sys/auth/<path>` return it. */
const Entry = Schema.Struct({
  type: Schema.String,
  description: Schema.String,
  accessor: Schema.optional(Schema.String),
  options: Schema.Record(Schema.String, Schema.String).pipe(Schema.NullOr, Schema.optional),
});

export interface Table {
  readonly resourceType: string;
  /** `mounts` or `auth`, below `sys/`. */
  readonly table: "mounts" | "auth";
  readonly noun: string;
}

const validPath = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** The path, or why it cannot be one. */
const checkPath = (resourceType: string, path: string) =>
  validPath.test(path) && path !== "sys" && path !== "auth" && path !== "cubbyhole"
    ? Effect.succeed(path)
    : Effect.fail(
        InvalidOpenBaoProps.make({
          resourceType,
          prop: "path",
          message: `"${path}" is not a free mount path (letters, digits, . _ - and /, no slash around it, not sys, auth or cubbyhole)`,
        }),
      );

/** The wire form of a type: what enabling it sends. */
const wireType = (type: string) =>
  type === "kv-v2" ? { type: "kv", options: { version: "2" } } : { type, options: {} };

/** The type as the props name it, from a table entry. */
const typeOf = (entry: typeof Entry.Type) =>
  entry.type === "kv" ? `kv-v${entry.options?.["version"] ?? "1"}` : entry.type;

/** Fails unless `found` is of the `wanted` type. */
const sameType = ({
  found,
  wanted,
}: {
  readonly found: MountAttributes;
  readonly wanted: string;
}) =>
  found.type === wanted
    ? Effect.void
    : Effect.fail(
        MountTypeMismatch.make({ path: found.path, expected: wanted, found: found.type }),
      );

/** Reads, enables, tunes and disables entries of one mount table. */
export const makeTable = Effect.fnUntraced(function* (table: Table) {
  const bao = yield* OpenBaoClient;
  const at = (path: string) => `sys/${table.table}/${path}`;

  /** The entry at `path`, or `undefined` if the path holds nothing. */
  const observe = Effect.fnUntraced(function* (path: string) {
    const entry = yield* bao.read(at(path), `reading ${table.noun} ${path}`, Entry);
    if (entry === undefined) return undefined;
    const attributes: MountAttributes = {
      path,
      type: typeOf(entry),
      description: entry.description,
      accessor: entry.accessor ?? "",
    };
    return attributes;
  });

  /** Makes the entry match: enabled if missing, its description set if it differs. */
  const ensure = Effect.fnUntraced(function* (props: {
    readonly path: string;
    readonly type: string;
    readonly description?: string | undefined;
  }) {
    const path = yield* checkPath(table.resourceType, props.path);
    const description = props.description ?? "";
    const found = yield* observe(path);
    if (found === undefined) {
      yield* bao.write(at(path), `enabling ${table.noun} ${path}`, {
        ...wireType(props.type),
        description,
      });
    } else {
      yield* sameType({ found, wanted: props.type });
      if (found.description !== description) {
        yield* bao.write(`${at(path)}/tune`, `changing ${table.noun} ${path}`, { description });
      }
    }
    const now = yield* observe(path);
    if (now === undefined) {
      return yield* OpenBaoUnexpectedResponse.make({
        operation: `enabling ${table.noun} ${path}`,
        path: at(path),
        reason: "nothing is there after it was enabled",
      });
    }
    yield* sameType({ found: now, wanted: props.type });
    return now;
  });

  const disable = (path: string) => bao.remove(at(path), `disabling ${table.noun} ${path}`);

  return { observe, ensure, disable };
});

interface MountProps {
  readonly path: string;
  readonly type: string;
  readonly description?: string;
}

const makeProvider = <P extends MountProps>(table: Table) =>
  Effect.gen(function* () {
    const { observe, ensure, disable } = yield* makeTable(table);
    return {
      list: () => Effect.succeed([]),
      stables: ["path", "accessor"] as Array<"path" | "accessor">,

      read: Effect.fnUntraced(function* ({
        olds,
        output,
      }: {
        readonly olds: { readonly path: string };
        readonly output: MountAttributes | undefined;
      }) {
        const path = output?.path ?? olds.path;
        // A refused read fails here: an engine the token may not see is never taken for a missing one.
        const found = yield* observe(path);
        if (found === undefined) return undefined;
        return output !== undefined ? found : Unowned(found);
      }),

      diff: Effect.fnUntraced(function* ({
        olds,
        news,
        output,
      }: {
        readonly olds: P;
        readonly news: Input<P>;
        readonly output: MountAttributes | undefined;
      }) {
        const update: Diff = { action: "update", stables: ["path", "accessor"] };
        if (!isResolved(news)) return undefined;
        const props: MountProps = news;
        const path = yield* checkPath(table.resourceType, props.path);
        if (path !== (output?.path ?? olds.path)) return { action: "replace" } satisfies Diff;
        const found = yield* observe(path);
        // Gone since the last deploy: enabled again, with a new accessor.
        if (found === undefined) return { action: "update", stables: ["path"] } satisfies Diff;
        if (found.type !== props.type) {
          return yield* MountTypeMismatch.make({ path, expected: props.type, found: found.type });
        }
        return found.description !== (props.description ?? "") ||
          found.accessor !== output?.accessor
          ? update
          : ({ action: "noop" } satisfies Diff);
      }),

      reconcile: ({ news }: { readonly news: P }) => ensure(news),

      delete: Effect.fnUntraced(function* ({ output }: { readonly output: MountAttributes }) {
        const found = yield* observe(output.path);
        // Only the engine this resource made or adopted: one of another type took the path since.
        if (found === undefined || found.accessor !== output.accessor) return;
        yield* disable(output.path);
      }),
    };
  });

export const SecretsMountProvider = Provider.effect(
  SecretsMount,
  makeProvider<SecretsMountProps>({
    resourceType: "OpenBao.SecretsMount",
    table: "mounts",
    noun: "secrets engine",
  }).pipe(Effect.map((provider) => SecretsMount.Provider.of(provider))),
);

export const AuthMethodProvider = Provider.effect(
  AuthMethod,
  makeProvider<AuthMethodProps>({
    resourceType: "OpenBao.AuthMethod",
    table: "auth",
    noun: "auth method",
  }).pipe(Effect.map((provider) => AuthMethod.Provider.of(provider))),
);
