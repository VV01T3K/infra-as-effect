import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { moved } from "../../lib/Moved.ts";
import { type Json, OpenBaoClient } from "./Client.ts";
import { OpenBaoUnexpectedResponse } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import {
  changedFields,
  checkName,
  checkSeconds,
  checkTokenProps,
  makeFields,
  type TokenProps,
  tokenFields,
} from "./Role.ts";

export interface AppRoleProps extends TokenProps {
  /** The AppRole auth method's path, e.g. `approle` (an `AuthMethod`'s `path`). Changing it replaces the role. */
  mount: string;
  /** The role's name. Changing it replaces the role, and with it the role ID. */
  name: string;
  /** Whether a login needs a secret ID besides the role ID. @default true */
  bindSecretId?: boolean;
  /** Addresses (CIDR) a secret ID may log in from; empty for any. @default [] */
  secretIdBoundCidrs?: ReadonlyArray<string>;
  /** How many logins a secret ID allows; 0 for no limit. @default 0 */
  secretIdNumUses?: number;
  /** Lifetime of a secret ID, in seconds; 0 for no limit. @default 0 */
  secretIdTtl?: number;
  /**
   * Whether secret IDs stay on the cluster that made them. Only a new role can change it, so changing it replaces
   * the role (and its role ID).
   * @default false
   */
  localSecretIds?: boolean;
}

export interface AppRoleAttributes {
  mount: string;
  name: string;
  /** The role ID a login presents; not a secret on its own. */
  roleId: string;
}

/**
 * A role of an AppRole auth method: a machine's login by role ID and secret ID. A setting removed from the props goes
 * back to OpenBao's default. Removing the resource deletes the role and the secret IDs it issued.
 *
 * @example
 * ```typescript
 * const approle = yield* OpenBao.AuthMethod("approle", { path: "approle", type: "approle" });
 * const agent = yield* OpenBao.AppRole("agent", {
 *   mount: approle.path,
 *   name: "agent",
 *   tokenPolicies: ["agent"],
 *   tokenType: "batch",
 *   tokenTtl: 900,
 *   secretIdTtl: 3600,
 * });
 * ```
 */
export interface AppRole extends Resource<
  "OpenBao.AppRole",
  AppRoleProps,
  AppRoleAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const AppRole = Resource<AppRole>("OpenBao.AppRole");

const resourceType = "OpenBao.AppRole";

/** The role's identity and every field a write sends, or the prop that cannot be applied. */
const desired = Effect.fnUntraced(function* (props: AppRoleProps) {
  const mount = yield* checkName({
    resourceType: resourceType,
    prop: "mount",
    value: props.mount,
    mount: true,
  });
  const name = yield* checkName({ resourceType: resourceType, prop: "name", value: props.name });
  yield* checkTokenProps(resourceType, props);
  yield* checkSeconds({
    resourceType: resourceType,
    prop: "secretIdNumUses",
    value: props.secretIdNumUses,
  });
  yield* checkSeconds({
    resourceType: resourceType,
    prop: "secretIdTtl",
    value: props.secretIdTtl,
  });
  const body: Json = {
    ...tokenFields(props),
    bind_secret_id: props.bindSecretId ?? true,
    secret_id_bound_cidrs: props.secretIdBoundCidrs ?? [],
    secret_id_num_uses: props.secretIdNumUses ?? 0,
    secret_id_ttl: props.secretIdTtl ?? 0,
  };
  return { mount, name, body, localSecretIds: props.localSecretIds ?? false };
});

const RoleId = Schema.Struct({ role_id: Schema.String });

const at = (mount: string, name: string) => `auth/${mount}/role/${name}`;
const noun = (mount: string, name: string) => `AppRole role ${mount}/${name}`;

export const AppRoleProvider = Provider.effect(
  AppRole,
  Effect.gen(function* () {
    const bao = yield* OpenBaoClient;
    const fields = yield* makeFields;

    const roleIdOf = Effect.fnUntraced(function* (mount: string, name: string) {
      const found = yield* bao.read(
        `${at(mount, name)}/role-id`,
        `reading the role ID of ${noun(mount, name)}`,
        RoleId,
      );
      if (found === undefined) {
        return yield* OpenBaoUnexpectedResponse.make({
          operation: `reading the role ID of ${noun(mount, name)}`,
          path: `${at(mount, name)}/role-id`,
          reason: "the role has no role ID",
        });
      }
      return found.role_id;
    });

    return AppRole.Provider.of({
      list: () => Effect.succeed([]),
      // No static stables: when the diff can't run (its inputs aren't known yet), Alchemy would hand them on
      // without waiting. The diff says what is stable when it runs.

      read: Effect.fn(function* ({ olds, output, previous }) {
        const { mount, name } = output ?? olds;
        // A refused read fails here: a role the token may not see is never taken for a missing one.
        const found = yield* fields.observe(at(mount, name), noun(mount, name));
        if (found === undefined) return undefined;
        const roleId = yield* roleIdOf(mount, name);
        const attributes: AppRoleAttributes = { mount, name, roleId };
        // Made again in its own place (deleteFirst), the role found is the one being replaced: ours, unless it was
        // made again by hand (another role ID).
        const ours =
          output !== undefined ||
          (previous?.mount === mount && previous.name === name && previous.roleId === roleId);
        return ours ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        const before = output ?? olds;
        if (!isResolved(news)) {
          return moved({ news, before: before, keys: ["mount", "name"] })
            ? ({ action: "replace" } as const)
            : undefined;
        }
        const want = yield* desired(news);
        if (want.mount !== before.mount || want.name !== before.name) {
          return { action: "replace" } as const;
        }
        const found = yield* fields.observe(at(want.mount, want.name), noun(want.mount, want.name));
        if (found === undefined) return { action: "update", stables: ["mount", "name"] } as const;
        // Only a new role takes another value; the same name has to be free first.
        if ((found["local_secret_ids"] ?? false) !== want.localSecretIds) {
          return { action: "replace", deleteFirst: true } as const;
        }
        // Its role ID changed by hand: handed on again once read back.
        if ((yield* roleIdOf(want.mount, want.name)) !== output?.roleId) {
          return { action: "update", stables: ["mount", "name"] } as const;
        }
        return changedFields({ want: want.body, have: found }).length > 0
          ? ({ action: "update", stables: ["mount", "name", "roleId"] } as const)
          : ({ action: "noop", stables: ["mount", "name", "roleId"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const want = yield* desired(news);
        const path = at(want.mount, want.name);
        const found = yield* fields.observe(path, noun(want.mount, want.name));
        if (found === undefined) {
          yield* fields.write(path, noun(want.mount, want.name), {
            ...want.body,
            local_secret_ids: want.localSecretIds,
          });
        } else {
          const changed = changedFields({ want: want.body, have: found });
          if (changed.length > 0) {
            yield* session.note(
              `writing ${noun(want.mount, want.name)}: ${Arr.join(changed, ", ")}`,
            );
            yield* fields.write(path, noun(want.mount, want.name), want.body);
          }
        }
        const attributes: AppRoleAttributes = {
          mount: want.mount,
          name: want.name,
          roleId: yield* roleIdOf(want.mount, want.name),
        };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        yield* fields.remove(at(output.mount, output.name), noun(output.mount, output.name));
      }),
    });
  }),
);
