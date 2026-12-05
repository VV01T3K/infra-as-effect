// Forgejo.AccessToken: an API and Git token of an account, made by the administrator.
import * as Admin from "@distilled.cloud/forgejo/admin";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import { allPages, type Connection, type Session, session } from "./Client.ts";
import { ForgejoNameTaken, ForgejoRequestFailed, InvalidForgejoProps } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { checkName } from "./Repository.ts";

export interface AccessTokenProps {
  /** The Forgejo it is on, and the administrator the deploy logs in as. */
  forgejo: Connection;
  /** The account the token acts as: a `Forgejo.User`'s, so the token waits for it. */
  username: string;
  /** Its name, unique among the account's tokens. Changing it replaces the token. */
  name: string;
  /** What it may do, as Forgejo names scopes: `read:repository`, `write:package`, `all`. Changing them replaces it. */
  scopes: ReadonlyArray<string>;
}

export interface AccessTokenAttributes {
  username: string;
  name: string;
  /** Forgejo's ID of the token. */
  id: number;
  scopes: ReadonlyArray<string>;
  /** The token. Forgejo shows it only once, when it is made: it is kept here, sealed in state like every secret. */
  token: Redacted.Redacted;
}

/**
 * A token of an account, made by the administrator. Forgejo shows a token only when it makes it, so a token that is
 * gone is made anew, and one of the same name the deploy did not make is never taken over: the deploy fails with
 * `ForgejoNameTaken` until it is removed by hand. A token cannot change, so other scopes replace it. Removing the
 * resource deletes the token.
 *
 * @example
 * ```typescript
 * const pull = yield* Forgejo.AccessToken("registry-pull", {
 *   forgejo,
 *   username: registry.username,
 *   name: "registry-pull",
 *   scopes: ["read:package"],
 * });
 * // pull.token: a Redacted
 * ```
 */
export interface AccessToken extends Resource<
  "Forgejo.AccessToken",
  AccessTokenProps,
  AccessTokenAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const AccessToken = Resource<AccessToken>("Forgejo.AccessToken");

const resourceType = "Forgejo.AccessToken";

const sorted = (scopes: ReadonlyArray<string>) => Arr.sort(Arr.dedupe([...scopes]), Order.String);

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  Arr.join(sorted(a), " ") === Arr.join(sorted(b), " ");

const desired = Effect.fnUntraced(function* (props: AccessTokenProps) {
  const username = yield* checkName({ resourceType, prop: "username", value: props.username });
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(props.name)) {
    return yield* InvalidForgejoProps.make({
      resourceType,
      prop: "name",
      reason: `"${props.name}" is not a token name (letters, digits, space _ . -)`,
    });
  }
  if (!Arr.isReadonlyArrayNonEmpty(props.scopes)) {
    return yield* InvalidForgejoProps.make({
      resourceType,
      prop: "scopes",
      reason: "list at least one scope: a token without one may do nothing",
    });
  }
  return { username, name: props.name, scopes: sorted(props.scopes) };
});

const noun = (username: string, name: string) => `${username}'s token ${name}`;

/** The account's token named `name`, or `undefined`. */
const observe = (forgejo: Session, username: string, name: string) =>
  forgejo
    .find(
      `reading ${noun(username, name)}`,
      allPages(({ page, limit }) => Admin.adminListUserAccessTokens({ username, page, limit })),
    )
    .pipe(Effect.map((tokens) => Arr.findFirst(tokens ?? [], (token) => token.name === name)));

const sameScopes = (found: Admin.AccessToken, scopes: ReadonlyArray<string>) =>
  sameList(found.scopes ?? [], scopes);

export const AccessTokenProvider = Provider.effect(
  AccessToken,
  Effect.gen(function* () {
    return AccessToken.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["username", "name"],

      // Only a token this resource made: one found under its name without state has a secret nobody here knows, so
      // it is never taken over, and `reconcile` refuses to replace it.
      read: Effect.fn(function* ({ olds, output }) {
        if (output === undefined) return undefined;
        const forgejo = yield* session(olds.forgejo);
        const found = yield* observe(forgejo, output.username, output.name);
        return Option.isSome(found) && found.value.id === output.id ? output : undefined;
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desired(news);
        const before = output ?? olds;
        if (want.username !== before.username || want.name !== before.name) {
          return { action: "replace" } as const;
        }
        // Forgejo cannot change a token's scopes: the old one goes first, so its name is free for the new one.
        if (!sameList(want.scopes, output?.scopes ?? olds.scopes)) {
          return { action: "replace", deleteFirst: true } as const;
        }
        const forgejo = yield* session(news.forgejo);
        const found = yield* observe(forgejo, want.username, want.name);
        return Option.isSome(found) && found.value.id === output?.id
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: ["username", "name"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, output, session: deploy }) {
        const want = yield* desired(news);
        const forgejo = yield* session(news.forgejo);
        const found = yield* observe(forgejo, want.username, want.name);
        if (
          Option.isSome(found) &&
          found.value.id === output?.id &&
          sameScopes(found.value, want.scopes)
        ) {
          return output;
        }
        const what = noun(want.username, want.name);
        if (Option.isSome(found)) {
          // One under the name that this resource did not make: someone's credential, never revoked here.
          if (found.value.id !== output?.id) {
            return yield* ForgejoNameTaken.make({ url: forgejo.url, what });
          }
          // This resource's own, with other scopes: made again.
          yield* deploy.note(`replacing ${what}: its scopes differ`);
          yield* forgejo
            .call(
              `deleting ${what}`,
              Admin.adminDeleteUserAccessToken({
                username: want.username,
                token: String(found.value.id),
              }),
            )
            .pipe(Effect.catchTag("ForgejoNotFound", () => Effect.void));
        }
        yield* deploy.note(`creating ${what}`);
        const made = yield* forgejo.call(
          `creating ${what}`,
          Admin.adminCreateUserAccessToken({
            username: want.username,
            name: want.name,
            scopes: [...want.scopes],
          }),
        );
        if (made.sha1 === undefined) {
          return yield* ForgejoRequestFailed.make({
            url: forgejo.url,
            operation: `creating ${what}`,
            reason: "the answer has no token",
          });
        }
        const attributes: AccessTokenAttributes = {
          username: want.username,
          name: want.name,
          id: made.id,
          scopes: want.scopes,
          token: Redacted.isRedacted(made.sha1) ? made.sha1 : Redacted.make(made.sha1),
        };
        return attributes;
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        const forgejo = yield* session(olds.forgejo);
        yield* (
          forgejo
            .call(
              `deleting ${noun(output.username, output.name)}`,
              Admin.adminDeleteUserAccessToken({
                username: output.username,
                token: String(output.id),
              }),
            )
            // The token or its account is gone already.
            .pipe(Effect.catchTag("ForgejoNotFound", () => Effect.void))
        );
      }),
    });
  }),
);
