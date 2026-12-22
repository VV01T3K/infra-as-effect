// SecretsMount and AuthMethod differ only in their mount table (sys/mounts, sys/auth): one implementation serves both.
import { Unowned } from "alchemy/AdoptPolicy";
import { type Diff, isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { moved } from "../../lib/Moved.ts";
import { OpenBaoClient } from "./Client.ts";
import { InvalidOpenBaoProps, MountTypeMismatch, OpenBaoUnexpectedResponse } from "./Errors.ts";
import { checkSeconds } from "./Role.ts";

export interface MountAttributes {
  path: string;
  type: string;
  description: string;
  /** OpenBao's ID of the mount, as policies' identity templates and audit logs name it. */
  accessor: string;
  /** The longest anything it issues may last, in seconds; 0: OpenBao's own limit. */
  maxTtl: number;
}

/** A mount table entry, as `sys/mounts/<path>` and `sys/auth/<path>` return it. */
const Entry = Schema.Struct({
  type: Schema.String,
  description: Schema.String,
  accessor: Schema.optional(Schema.String),
  options: Schema.Record(Schema.String, Schema.String).pipe(Schema.NullOr, Schema.optional),
  config: Schema.Struct({ max_lease_ttl: Schema.optional(Schema.Int) }).pipe(Schema.optional),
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

/** Whether `found` has the longest lifetime the props ask for, if they ask for one. */
const sameLimit = ({
  found,
  wanted,
}: {
  readonly found: MountAttributes;
  readonly wanted: number | undefined;
}) => wanted === undefined || found.maxTtl === wanted;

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
      maxTtl: entry.config?.max_lease_ttl ?? 0,
    };
    return attributes;
  });

  /** Makes the entry match: enabled if missing, its description and longest lifetime set if they differ. */
  const ensure = Effect.fnUntraced(function* (props: {
    readonly path: string;
    readonly type: string;
    readonly description?: string | undefined;
    readonly maxTtl?: number | undefined;
  }) {
    const path = yield* checkPath(table.resourceType, props.path);
    const description = props.description ?? "";
    yield* checkSeconds({
      resourceType: table.resourceType,
      prop: "maxTtl",
      value: props.maxTtl,
    });
    const limit = props.maxTtl === undefined ? {} : { max_lease_ttl: `${props.maxTtl}s` };
    const found = yield* observe(path);
    if (found === undefined) {
      yield* bao.write(at(path), `enabling ${table.noun} ${path}`, {
        ...wireType(props.type),
        description,
        config: limit,
      });
    } else {
      yield* sameType({ found, wanted: props.type });
      if (found.description !== description || !sameLimit({ found, wanted: props.maxTtl })) {
        yield* bao.write(`${at(path)}/tune`, `changing ${table.noun} ${path}`, {
          description,
          ...limit,
        });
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
  readonly maxTtl?: number;
}

export const makeProvider = <P extends MountProps>(table: Table) =>
  Effect.gen(function* () {
    const { observe, ensure, disable } = yield* makeTable(table);
    return {
      list: () => Effect.succeed([]),
      // No static stables: when the diff can't run (its inputs aren't known yet), Alchemy would hand `path` on
      // without waiting, and what is kept under it could go first. The diff says what is stable when it runs.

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
        const before = { path: output?.path ?? olds.path };
        if (!isResolved(news)) {
          if (moved({ news, before, keys: ["path"] })) return { action: "replace" } satisfies Diff;
          const path = Predicate.hasProperty(news, "path") ? news.path : undefined;
          if (typeof path !== "string") return undefined;
          // Its path known and kept: whether the engine is still there is seen all the same, so what is kept under
          // it waits only when it has to.
          const kept = yield* observe(path);
          return kept !== undefined && kept.accessor === output?.accessor
            ? update
            : ({ action: "update", stables: [] } satisfies Diff);
        }
        const props: MountProps = news;
        const path = yield* checkPath(table.resourceType, props.path);
        if (path !== before.path) return { action: "replace" } satisfies Diff;
        const found = yield* observe(path);
        // Gone since the last deploy: enabled again, with a new accessor. Nothing is stable, so what is kept under
        // the path waits for the engine instead of racing it.
        if (found === undefined) return { action: "update", stables: [] } satisfies Diff;
        if (found.type !== props.type) {
          return yield* MountTypeMismatch.make({ path, expected: props.type, found: found.type });
        }
        return found.description !== (props.description ?? "") ||
          !sameLimit({ found, wanted: props.maxTtl }) ||
          found.accessor !== output?.accessor
          ? update
          : ({ action: "noop", stables: ["path", "accessor"] } satisfies Diff);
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
