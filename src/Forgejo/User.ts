// Forgejo.User: an account for a tool (Renovate, CI's image registry), used only through its tokens.
import * as Admin from "@distilled.cloud/forgejo/admin";
import * as Users from "@distilled.cloud/forgejo/user";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Redacted from "effect/Redacted";
import { type Connection, session } from "./Client.ts";
import { ForgejoRequestFailed, InvalidForgejoProps } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { checkName } from "./Repository.ts";

export type Visibility = "public" | "limited" | "private";

export interface UserProps {
  /** The Forgejo it is on, and the administrator the deploy logs in as. */
  forgejo: Connection;
  /** Its login name. Changing it replaces the account, deleting the old one and what it owns. */
  username: string;
  email: string;
  /** @default false */
  admin?: boolean;
  /** Who may see the account: anyone, signed-in users, or only its organizations. @default "private" */
  visibility?: Visibility;
}

export interface UserAttributes {
  username: string;
  /** Forgejo's ID of the account. */
  id: number;
}

/**
 * An account that nobody signs in to: its password is random and kept nowhere (as infra-as-script's Renovate and
 * registry accounts), and it acts only through `Forgejo.AccessToken`s. Each deploy reads it and sets what differs
 * (email, administrator, visibility). Removing the resource deletes the account and everything it owns.
 *
 * An account that exists before its first deploy is taken over only with `adopt(true)` or `--adopt`.
 *
 * @example
 * ```typescript
 * const renovate = yield* Forgejo.User("renovate", { forgejo, username: "renovate", email: "renovate@lab.test" });
 * ```
 */
export interface User extends Resource<
  "Forgejo.User",
  UserProps,
  UserAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const User = Resource<User>("Forgejo.User");

const resourceType = "Forgejo.User";

const desired = Effect.fnUntraced(function* (props: UserProps) {
  const username = yield* checkName({ resourceType, prop: "username", value: props.username });
  if (!/^[^@\s]+@[^@\s]+$/.test(props.email)) {
    return yield* InvalidForgejoProps.make({
      resourceType,
      prop: "email",
      reason: `"${props.email}" is not an email address`,
    });
  }
  return {
    username,
    email: props.email,
    admin: props.admin ?? false,
    visibility: props.visibility ?? "private",
  };
});

type Desired = Effect.Success<ReturnType<typeof desired>>;

const differs = (found: Users.User, want: Desired) =>
  found.email !== want.email ||
  found.is_admin !== want.admin ||
  found.visibility !== want.visibility;

const noun = (username: string) => `account ${username}`;

export const UserProvider = Provider.effect(
  User,
  Effect.gen(function* () {
    return User.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["username", "id"],

      read: Effect.fn(function* ({ olds, output }) {
        const username = output?.username ?? olds.username;
        const forgejo = yield* session(olds.forgejo);
        const found = yield* forgejo.find(`reading ${noun(username)}`, Users.getUser({ username }));
        if (found === undefined) return undefined;
        const attributes: UserAttributes = { username, id: found.id };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desired(news);
        if (want.username !== (output?.username ?? olds.username))
          return { action: "replace" } as const;
        const forgejo = yield* session(news.forgejo);
        const found = yield* forgejo.find(
          `reading ${noun(want.username)}`,
          Users.getUser({ username: want.username }),
        );
        return found === undefined || found.id !== output?.id || differs(found, want)
          ? ({ action: "update", stables: ["username"] } as const)
          : ({ action: "noop" } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session: deploy }) {
        const want = yield* desired(news);
        const forgejo = yield* session(news.forgejo);
        const read = forgejo.find(
          `reading ${noun(want.username)}`,
          Users.getUser({ username: want.username }),
        );
        const observed = yield* read;
        if (observed === undefined) {
          yield* deploy.note(`creating ${noun(want.username)}`);
          // A password nobody keeps: the account is used only through its tokens.
          const password = yield* Effect.sync(() =>
            Redacted.make(Hex.encode(SecureRandom.randomBytesUnsafe(32))),
          );
          yield* forgejo.call(
            `creating ${noun(want.username)}`,
            Admin.adminCreateUser({
              username: want.username,
              email: want.email,
              password,
              must_change_password: false,
              send_notify: false,
              visibility: want.visibility,
            }),
          );
        }
        const created = observed ?? (yield* read);
        if (created === undefined) {
          return yield* ForgejoRequestFailed.make({
            url: forgejo.url,
            operation: `creating ${noun(want.username)}`,
            reason: "it is not there after it was made",
          });
        }
        if (differs(created, want)) {
          yield* deploy.note(`changing ${noun(want.username)}`);
          yield* forgejo.call(
            `changing ${noun(want.username)}`,
            Admin.adminEditUser({
              username: want.username,
              email: want.email,
              admin: want.admin,
              visibility: want.visibility,
            }),
          );
        }
        const attributes: UserAttributes = { username: want.username, id: created.id };
        return attributes;
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        const forgejo = yield* session(olds.forgejo);
        const found = yield* forgejo.find(
          `reading ${noun(output.username)}`,
          Users.getUser({ username: output.username }),
        );
        // Only the account this resource made or adopted.
        if (found === undefined || found.id !== output.id) return;
        yield* forgejo
          .call(
            `deleting ${noun(output.username)}`,
            Admin.adminDeleteUser({ username: output.username, purge: true }),
          )
          .pipe(Effect.catchTag("ForgejoNotFound", () => Effect.void));
      }),
    });
  }),
);
