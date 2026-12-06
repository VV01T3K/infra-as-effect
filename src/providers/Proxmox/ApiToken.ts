import * as Access from "@distilled.cloud/proxmox/access";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { call, type Requirements } from "./Access.ts";
import type { Providers } from "./Providers.ts";

export interface ApiTokenProps {
  /** The token's user, `name@realm`. Changing it, or `tokenid`, replaces the token. */
  userid: string;
  tokenid: string;
  /**
   * Whether the token has only the permissions given to it, rather than all of its user's.
   * @default false
   */
  privsep?: boolean;
  comment?: string;
}

export interface ApiTokenAttributes {
  userid: string;
  tokenid: string;
  /** `user@realm!tokenid`. */
  fullTokenid: string;
  privsep: boolean;
  /** Proxmox VE shows it once, when the token is made; sealed in state. */
  secret: Redacted.Redacted;
}

/**
 * An API token of a Proxmox VE user. Its secret exists only in state: a token taken over by adoption, or missing
 * from state, is made anew with a new secret; a change of `privsep` or `comment` keeps it. Removing the resource
 * deletes the token.
 */
export interface ApiToken extends Resource<
  "Proxmox.ApiToken",
  ApiTokenProps,
  ApiTokenAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const ApiToken = Resource<ApiToken>("Proxmox.ApiToken");

export const ApiTokenProvider = Provider.effect(
  ApiToken,
  Effect.gen(function* () {
    const context = yield* Effect.context<Requirements>();

    /** The token as Proxmox VE lists it, or `undefined`; a missing user has no tokens. */
    const observe = (userid: string, tokenid: string) =>
      Access.getAccessUsers({ full: 1 }).pipe(
        call("reading the users"),
        Effect.map((users) => {
          const user = Option.getOrUndefined(
            Arr.findFirst(users, (entry) => entry.userid === userid),
          );
          if (user === undefined) return undefined;
          const token = Option.getOrUndefined(
            Arr.findFirst(user.tokens ?? [], (entry) => entry.tokenid === tokenid),
          );
          if (token === undefined) return undefined;
          return {
            privsep: token.privsep === 1 || token.privsep === true,
            comment: token.comment ?? "",
          };
        }),
        Effect.provideContext(context),
      );

    const make = Effect.fnUntraced(function* (props: ApiTokenProps) {
      const made = yield* Access.postAccessUsersByUseridTokenByTokenid({
        userid: props.userid,
        tokenid: props.tokenid,
        privsep: props.privsep === true ? 1 : 0,
        comment: props.comment ?? "",
      }).pipe(
        call(`making token ${props.userid}!${props.tokenid}`),
        Effect.provideContext(context),
      );
      const attributes: ApiTokenAttributes = {
        userid: props.userid,
        tokenid: props.tokenid,
        fullTokenid: made["full-tokenid"],
        privsep: props.privsep === true,
        secret: Redacted.make(made.value),
      };
      return attributes;
    });

    const remove = (userid: string, tokenid: string) =>
      Access.deleteAccessUsersByUseridTokenByTokenid({ userid, tokenid }).pipe(
        call(`deleting token ${userid}!${tokenid}`),
        Effect.provideContext(context),
      );

    return ApiToken.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["userid", "tokenid"],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const { userid, tokenid } = output ?? olds;
        const live = yield* observe(userid, tokenid);
        if (live === undefined) return undefined;
        if (output !== undefined) return { ...output, privsep: live.privsep };
        const found: ApiTokenAttributes = {
          userid,
          tokenid,
          fullTokenid: `${userid}!${tokenid}`,
          privsep: live.privsep,
          secret: Redacted.make(""),
        };
        const ours = previous?.userid === userid && previous.tokenid === tokenid;
        return ours ? found : Unowned(found);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const identity = output ?? olds;
        if (identity.userid !== news.userid || identity.tokenid !== news.tokenid) {
          return { action: "replace" } as const;
        }
        const live = yield* observe(news.userid, news.tokenid);
        if (
          live === undefined ||
          output === undefined ||
          Redacted.value(output.secret) === "" ||
          live.privsep !== (news.privsep === true) ||
          live.comment !== (news.comment ?? "")
        ) {
          return { action: "update", stables: ["userid", "tokenid"] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news, output }) {
        const live = yield* observe(news.userid, news.tokenid);
        const known = output !== undefined && Redacted.value(output.secret) !== "";
        const privsep = news.privsep === true;
        const comment = news.comment ?? "";
        if (live !== undefined && known) {
          // Its settings change in place: the secret stays, and so does every login that uses it.
          if (live.privsep !== privsep || live.comment !== comment) {
            yield* Access.putAccessUsersByUseridTokenByTokenid({
              userid: news.userid,
              tokenid: news.tokenid,
              privsep: privsep ? 1 : 0,
              comment,
            }).pipe(
              call(`changing token ${news.userid}!${news.tokenid}`),
              Effect.provideContext(context),
            );
          }
          const attributes: ApiTokenAttributes = { ...output, privsep };
          return attributes;
        }
        // A token's secret can't be read back: one this deploy doesn't know is made anew.
        if (live !== undefined) yield* remove(news.userid, news.tokenid);
        return yield* make(news);
      }),

      delete: Effect.fn(function* ({ output }) {
        if ((yield* observe(output.userid, output.tokenid)) === undefined) return;
        yield* remove(output.userid, output.tokenid);
      }),
    });
  }),
);
