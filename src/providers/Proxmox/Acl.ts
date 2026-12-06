import * as Access from "@distilled.cloud/proxmox/access";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { call, type Requirements } from "./Access.ts";
import type { Providers } from "./Providers.ts";

export interface AclProps {
  /**
   * Where the role applies, and below. A role set on a deeper path replaces what the user inherits there: one set on
   * a storage once took a token's read rights away and made every template look gone.
   */
  path: string;
  roleid: string;
  /** The user, `name@realm`. Changing any prop replaces the entry. */
  userid: string;
}

export interface AclAttributes {
  path: string;
  roleid: string;
  userid: string;
}

/** One entry of Proxmox VE's access control list: `roleid` for `userid` on `path`, inherited below it. */
export interface Acl extends Resource<"Proxmox.Acl", AclProps, AclAttributes, never, Providers> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Acl = Resource<Acl>("Proxmox.Acl");

const same = (a: AclProps, b: AclProps) =>
  a.path === b.path && a.roleid === b.roleid && a.userid === b.userid;

export const AclProvider = Provider.effect(
  Acl,
  Effect.gen(function* () {
    const context = yield* Effect.context<Requirements>();

    const exists = (entry: AclProps) =>
      Access.getAccessAcl({}).pipe(
        call("reading the access control list"),
        Effect.map((acl) =>
          Arr.some(
            acl,
            (item) =>
              item.type === "user" &&
              item.ugid === entry.userid &&
              item.path === entry.path &&
              item.roleid === entry.roleid &&
              item.propagate !== 0 &&
              item.propagate !== false,
          ),
        ),
        Effect.provideContext(context),
      );

    const write = (entry: AclProps, remove: boolean) =>
      Access.putAccessAcl({
        path: entry.path,
        roles: entry.roleid,
        users: entry.userid,
        propagate: 1,
        ...(remove ? { delete: 1 } : {}),
      }).pipe(
        call(
          `${remove ? "removing" : "setting"} ${entry.roleid} for ${entry.userid} on ${entry.path}`,
        ),
        Effect.provideContext(context),
      );

    return Acl.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["path", "roleid", "userid"],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const entry = output ?? olds;
        if (!(yield* exists(entry))) return undefined;
        const attributes: AclAttributes = { ...entry };
        const ours = output !== undefined || (previous !== undefined && same(previous, entry));
        return ours ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        if (!same(output ?? olds, news)) return { action: "replace" } as const;
        return (yield* exists(news))
          ? ({ action: "noop" } as const)
          : ({ action: "update" } as const);
      }),

      reconcile: Effect.fn(function* ({ news }) {
        if (!(yield* exists(news))) yield* write(news, false);
        const attributes: AclAttributes = {
          path: news.path,
          roleid: news.roleid,
          userid: news.userid,
        };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        if (yield* exists(output)) yield* write(output, true);
      }),
    });
  }),
);
