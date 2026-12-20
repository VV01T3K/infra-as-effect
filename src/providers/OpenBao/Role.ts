// OpenBao keeps the fields a write leaves out, so every role-like write sends every field (a prop left out as
// OpenBao's default), and every plan compares all of them.
import { Unowned } from "alchemy/AdoptPolicy";
import { type Diff, isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Function from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { moved } from "../../lib/Moved.ts";
import { type Json, OpenBaoClient } from "./Client.ts";
import { InvalidOpenBaoProps } from "./Errors.ts";

/** The token settings every auth role has, in seconds where they are times. */
export interface TokenProps {
  /** Policies the login's token carries. @default [] */
  tokenPolicies?: ReadonlyArray<string>;
  /** Whether the token also carries the `default` policy. @default false */
  tokenNoDefaultPolicy?: boolean;
  /** Lifetime of the token, in seconds; 0 is the mount's default. @default 0 */
  tokenTtl?: number;
  /** Longest lifetime with renewals, in seconds; 0 is the mount's default. @default 0 */
  tokenMaxTtl?: number;
  /** Hard limit on the lifetime, in seconds; 0 for none. @default 0 */
  tokenExplicitMaxTtl?: number;
  /** Renewal period of a periodic token, in seconds; 0 for none. @default 0 */
  tokenPeriod?: number;
  /** How many times the token may be used; 0 for no limit. @default 0 */
  tokenNumUses?: number;
  /** `batch` tokens cannot be renewed or make child tokens; `default` is the mount's choice. @default "default" */
  tokenType?: "default" | "service" | "batch";
  /** Addresses (CIDR) the token may be used from; empty for any. @default [] */
  tokenBoundCidrs?: ReadonlyArray<string>;
}

/**
 * An address range as OpenBao keeps it: a single address (`/32`, `/128`) without its prefix length, so what a plan
 * reads back compares equal to what was written.
 */
const asStored = (cidr: string) =>
  Function.pipe(
    cidr,
    Str.replace(/^([\d.]+)\/32$/, "$1"),
    Str.replace(/^([\da-fA-F:.]*:[\da-fA-F:.]*)\/128$/, "$1"),
  );

/** Every token field, a prop left out as OpenBao's default. */
export const tokenFields = (props: TokenProps): Json => ({
  token_policies: props.tokenPolicies ?? [],
  token_no_default_policy: props.tokenNoDefaultPolicy ?? false,
  token_ttl: props.tokenTtl ?? 0,
  token_max_ttl: props.tokenMaxTtl ?? 0,
  token_explicit_max_ttl: props.tokenExplicitMaxTtl ?? 0,
  token_period: props.tokenPeriod ?? 0,
  token_num_uses: props.tokenNumUses ?? 0,
  token_type: props.tokenType ?? "default",
  token_bound_cidrs: Arr.map(props.tokenBoundCidrs ?? [], asStored),
  token_strictly_bind_ip: false,
});

/** Checks that `value` is a whole number of seconds, 0 or more. */
export const checkSeconds = ({
  resourceType,
  prop,
  value,
}: {
  readonly resourceType: string;
  readonly prop: string;
  readonly value: number | undefined;
}) =>
  value === undefined || (Number.isInteger(value) && value >= 0)
    ? Effect.void
    : Effect.fail(
        InvalidOpenBaoProps.make({
          resourceType,
          prop,
          message: `${value} is not a whole number of seconds, 0 or more`,
        }),
      );

/** Checks the token props of an auth role. */
export const checkTokenProps = Effect.fnUntraced(function* (
  resourceType: string,
  props: TokenProps,
) {
  for (const prop of [
    "tokenTtl",
    "tokenMaxTtl",
    "tokenExplicitMaxTtl",
    "tokenPeriod",
    "tokenNumUses",
  ] as const) {
    yield* checkSeconds({ resourceType, prop, value: props[prop] });
  }
});

/** A role's name or a mount path: what may stand in an API path. */
const validSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const validMount = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

export const checkName = ({
  resourceType,
  prop,
  value,
  mount = false,
}: {
  readonly resourceType: string;
  readonly prop: string;
  readonly value: string;
  readonly mount?: boolean;
}) =>
  (mount ? validMount : validSegment).test(value)
    ? Effect.succeed(value)
    : Effect.fail(
        InvalidOpenBaoProps.make({
          resourceType,
          prop,
          message: `"${value}" is not a ${mount ? "mount path" : "name"} (letters, digits, . _ -${mount ? " and /, no slash around it" : ""})`,
        }),
      );

/**
 * A value as compared: OpenBao reads an empty list or map back as `null` or as empty. Strings compare exactly (a
 * claim's value is matched verbatim); maps by content, whatever their key order (`Equal.equals`).
 */
const canonical = (value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (Arr.isArray(value)) return value.length === 0 ? null : Arr.map(value, canonical);
  if (Predicate.isObject(value)) {
    const map: Json = value;
    return Record.isEmptyRecord(map) ? null : Record.map(map, canonical);
  }
  return value;
};

/** The fields of `want` whose value OpenBao holds differently in `have`. */
export const changedFields = ({
  want,
  have,
}: {
  readonly want: Json;
  readonly have: Json;
}): ReadonlyArray<string> =>
  Arr.filter(Record.keys(want), (key) => !Equal.equals(canonical(want[key]), canonical(have[key])));

const Fields = Schema.Record(Schema.String, Schema.Unknown);

/** Reads, writes and deletes role-like objects: every field at once. */
export const makeFields = Effect.gen(function* () {
  const bao = yield* OpenBaoClient;
  return {
    /** Every field at `path`, or `undefined` if nothing is there. */
    observe: (path: string, noun: string) =>
      bao
        .read(path, `reading ${noun}`, Fields)
        .pipe(Effect.map((found): Json | undefined => found)),
    /** Writes every field of `body` to `path`. */
    write: (path: string, noun: string, body: Json) =>
      bao.write(path, `writing ${noun}`, body).pipe(Effect.asVoid),
    remove: (path: string, noun: string) => bao.remove(path, `deleting ${noun}`),
  };
});

export interface RoleAttributes {
  mount: string;
  name: string;
}

export interface DesiredRole {
  readonly mount: string;
  readonly name: string;
  readonly body: Json;
}

/** Builds the `list`/`read`/`diff`/`reconcile`/`delete` lifecycle for a role stored as a flat set of fields. */
export const makeRoleProvider = <P extends RoleAttributes, E>({
  roleAt,
  roleNoun,
  desiredRole,
}: {
  readonly roleAt: (mount: string, name: string) => string;
  readonly roleNoun: (mount: string, name: string) => string;
  readonly desiredRole: (props: P) => Effect.Effect<DesiredRole, E>;
}) =>
  Effect.gen(function* () {
    const fields = yield* makeFields;

    return {
      list: () => Effect.succeed([]),

      read: Effect.fn(function* ({
        olds,
        output,
      }: {
        readonly olds: RoleAttributes;
        readonly output: RoleAttributes | undefined;
      }) {
        const { mount, name } = output ?? olds;
        const found = yield* fields.observe(roleAt(mount, name), roleNoun(mount, name));
        if (found === undefined) return undefined;
        const attributes: RoleAttributes = { mount, name };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({
        olds,
        news,
        output,
      }: {
        readonly olds: P;
        readonly news: Input<P>;
        readonly output: RoleAttributes | undefined;
      }) {
        const before = output ?? olds;
        if (!isResolved(news)) {
          return moved({ news, before, keys: ["mount", "name"] })
            ? ({ action: "replace" } satisfies Diff)
            : undefined;
        }
        const want = yield* desiredRole(news);
        if (want.mount !== before.mount || want.name !== before.name) {
          return { action: "replace" } satisfies Diff;
        }
        const found = yield* fields.observe(
          roleAt(want.mount, want.name),
          roleNoun(want.mount, want.name),
        );
        return found === undefined || changedFields({ want: want.body, have: found }).length > 0
          ? ({ action: "update", stables: ["mount", "name"] } satisfies Diff)
          : ({ action: "noop", stables: ["mount", "name"] } satisfies Diff);
      }),

      reconcile: Effect.fn(function* ({
        news,
        session,
      }: {
        readonly news: P;
        readonly session: { readonly note: (message: string) => Effect.Effect<void> };
      }) {
        const want = yield* desiredRole(news);
        const path = roleAt(want.mount, want.name);
        const found = yield* fields.observe(path, roleNoun(want.mount, want.name));
        const changed =
          found === undefined ? ["(all)"] : changedFields({ want: want.body, have: found });
        if (changed.length > 0) {
          yield* session.note(
            `writing ${roleNoun(want.mount, want.name)}: ${Arr.join(changed, ", ")}`,
          );
          yield* fields.write(path, roleNoun(want.mount, want.name), want.body);
        }
        const attributes: RoleAttributes = { mount: want.mount, name: want.name };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }: { readonly output: RoleAttributes }) {
        yield* fields.remove(
          roleAt(output.mount, output.name),
          roleNoun(output.mount, output.name),
        );
      }),
    };
  });
