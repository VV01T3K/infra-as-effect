import * as Access from "@distilled.cloud/proxmox/access";
import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { call, type Requirements } from "./Access.ts";
import type { Providers } from "./Providers.ts";

export interface UserProps {
  /** `name@realm`; a `pve` realm user needs no account on the machine. Changing it replaces the user. */
  userid: string;
  comment?: string;
}

export interface UserAttributes {
  userid: string;
  comment: string;
}

/**
 * A user on Proxmox VE's access API, without a password: it logs in only through its API tokens. Removing the
 * resource deletes the user, its tokens and its permissions.
 *
 * A user that exists before its first deploy is taken over only when adopted.
 */
export interface User extends Resource<
  "Proxmox.User",
  UserProps,
  UserAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const User = Resource<User>("Proxmox.User");

export const UserProvider = Provider.effect(
  User,
  Effect.gen(function* () {
    const context = yield* Effect.context<Requirements>();

    const observe = (userid: string) =>
      Access.getAccessUsers({}).pipe(
        call("reading the users"),
        Effect.map((users) => {
          const user = Option.getOrUndefined(
            Arr.findFirst(users, (entry) => entry.userid === userid),
          );
          if (user === undefined) return undefined;
          const attributes: UserAttributes = { userid, comment: user.comment ?? "" };
          return attributes;
        }),
        Effect.provideContext(context),
      );

    return User.Provider.of({
      list: () => Effect.succeed([]),
      stables: [],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const userid = (output ?? olds).userid;
        const live = yield* observe(userid);
        if (live === undefined) return undefined;
        const ours = output !== undefined || previous?.userid === userid;
        return ours ? live : Unowned(live);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        if ((output ?? olds).userid !== news.userid) return { action: "replace" } as const;
        const live = yield* observe(news.userid);
        if (live?.comment !== (news.comment ?? "") || havePropsChanged(olds, news)) {
          return { action: "update", stables: [] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news }) {
        const comment = news.comment ?? "";
        const live = yield* observe(news.userid);
        if (live === undefined) {
          yield* Access.postAccessUsers({ userid: news.userid, comment }).pipe(
            call(`creating user ${news.userid}`),
            Effect.provideContext(context),
          );
        } else if (live.comment !== comment) {
          yield* Access.putAccessUsersByUserid({ userid: news.userid, comment }).pipe(
            call(`updating user ${news.userid}`),
            Effect.provideContext(context),
          );
        }
        const attributes: UserAttributes = { userid: news.userid, comment };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        if ((yield* observe(output.userid)) === undefined) return;
        yield* Access.deleteAccessUsersByUserid({ userid: output.userid }).pipe(
          call(`deleting user ${output.userid}`),
          Effect.provideContext(context),
        );
      }),
    });
  }),
);
