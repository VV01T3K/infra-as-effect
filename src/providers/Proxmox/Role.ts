import * as Access from "@distilled.cloud/proxmox/access";
import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { call, privilegeList, type Requirements } from "./Access.ts";
import type { Providers } from "./Providers.ts";

export interface RoleProps {
  /** The role's name. Changing it replaces the role. */
  roleid: string;
  /** Exactly these privileges, e.g. `VM.Audit`. */
  privileges: ReadonlyArray<string>;
}

export interface RoleAttributes {
  roleid: string;
  /** Sorted, comma-joined. */
  privileges: string;
}

/**
 * A role on Proxmox VE's access API, with exactly its privileges. Removing the resource deletes the role.
 *
 * A role that exists before its first deploy is taken over only when adopted.
 */
export interface Role extends Resource<
  "Proxmox.Role",
  RoleProps,
  RoleAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Role = Resource<Role>("Proxmox.Role");

export const RoleProvider = Provider.effect(
  Role,
  Effect.gen(function* () {
    const context = yield* Effect.context<Requirements>();

    const observe = (roleid: string) =>
      Access.getAccessRoles({}).pipe(
        call("reading the roles"),
        Effect.map((roles) => {
          const role = Option.getOrUndefined(
            Arr.findFirst(roles, (entry) => entry.roleid === roleid),
          );
          if (role === undefined) return undefined;
          const attributes: RoleAttributes = {
            roleid,
            privileges: privilegeList(Arr.filter(Str.split(role.privs ?? "", ","), Str.isNonEmpty)),
          };
          return attributes;
        }),
        Effect.provideContext(context),
      );

    return Role.Provider.of({
      list: () => Effect.succeed([]),
      stables: [],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const roleid = (output ?? olds).roleid;
        const live = yield* observe(roleid);
        if (live === undefined) return undefined;
        const ours = output !== undefined || previous?.roleid === roleid;
        return ours ? live : Unowned(live);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        if ((output ?? olds).roleid !== news.roleid) return { action: "replace" } as const;
        const live = yield* observe(news.roleid);
        if (live?.privileges !== privilegeList(news.privileges) || havePropsChanged(olds, news)) {
          return { action: "update", stables: [] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news }) {
        const privs = privilegeList(news.privileges);
        const live = yield* observe(news.roleid);
        const write =
          live === undefined
            ? Access.postAccessRoles({ roleid: news.roleid, privs })
            : Access.putAccessRolesByRoleid({ roleid: news.roleid, privs, append: 0 });
        if (live?.privileges !== privs) {
          yield* write.pipe(call(`writing role ${news.roleid}`), Effect.provideContext(context));
        }
        const attributes: RoleAttributes = { roleid: news.roleid, privileges: privs };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        if ((yield* observe(output.roleid)) === undefined) return;
        yield* Access.deleteAccessRolesByRoleid({ roleid: output.roleid }).pipe(
          call(`deleting role ${output.roleid}`),
          Effect.provideContext(context),
        );
      }),
    });
  }),
);
