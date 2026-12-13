import * as Repo from "@distilled.cloud/forgejo/repository";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { moved } from "../../lib/Moved.ts";
import { type Connection, type Session, session } from "./Client.ts";
import type { Providers } from "./Providers.ts";
import { checkName } from "./Repository.ts";

export type Permission = "read" | "write" | "admin";

export interface CollaboratorProps {
  /** The Forgejo it is on, and the administrator the deploy logs in as. */
  forgejo: Connection;
  /** The repository's owner and name: a `Forgejo.Repository`'s, so the access waits for it. */
  owner: string;
  repository: string;
  /** The account given access. Changing the repository or the account replaces the access. */
  username: string;
  permission: Permission;
}

export interface CollaboratorAttributes {
  owner: string;
  repository: string;
  username: string;
  permission: Permission;
}

/**
 * An account's access to a repository, as one of its collaborators. Removing the resource takes the access away.
 *
 * @example
 * ```typescript
 * yield* Forgejo.Collaborator("renovate-infra", {
 *   forgejo,
 *   owner: infra.owner,
 *   repository: infra.name,
 *   username: renovate.username,
 *   permission: "write",
 * });
 * ```
 */
export interface Collaborator extends Resource<
  "Forgejo.Collaborator",
  CollaboratorProps,
  CollaboratorAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Collaborator = Resource<Collaborator>("Forgejo.Collaborator");

const resourceType = "Forgejo.Collaborator";

const desired = Effect.fnUntraced(function* (props: CollaboratorProps) {
  return {
    owner: yield* checkName({ resourceType, prop: "owner", value: props.owner }),
    repository: yield* checkName({ resourceType, prop: "repository", value: props.repository }),
    username: yield* checkName({ resourceType, prop: "username", value: props.username }),
    permission: props.permission,
  };
});

const noun = (owner: string, repository: string, username: string) =>
  `${username}'s access to ${owner}/${repository}`;

/** The account's permission as a collaborator, or `undefined` if it is none. */
const observe = Effect.fnUntraced(function* (
  forgejo: Session,
  owner: string,
  repository: string,
  username: string,
) {
  const operation = `reading ${noun(owner, repository, username)}`;
  const isCollaborator = yield* forgejo.find(
    operation,
    Repo.repoCheckCollaborator({ owner, repo: repository, collaborator: username }).pipe(
      Effect.as(true),
    ),
  );
  if (isCollaborator === undefined) return undefined;
  const found = yield* forgejo.call(
    operation,
    Repo.getRepoPermissions({ owner, repo: repository, collaborator: username }),
  );
  return found.permission ?? "";
});

export const CollaboratorProvider = Provider.effect(
  Collaborator,
  Effect.gen(function* () {
    return Collaborator.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["owner", "repository", "username"],

      read: Effect.fn(function* ({ olds, output }) {
        const { owner, repository, username } = output ?? olds;
        const forgejo = yield* session(olds.forgejo);
        const permission = yield* observe(forgejo, owner, repository, username);
        if (permission === undefined) return undefined;
        const attributes: CollaboratorAttributes = {
          owner,
          repository,
          username,
          permission: permission === "admin" || permission === "write" ? permission : "read",
        };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        const before = output ?? olds;
        if (!isResolved(news)) {
          return moved({ news, before: before, keys: ["owner", "repository", "username"] })
            ? ({ action: "replace" } as const)
            : undefined;
        }
        const want = yield* desired(news);
        if (
          want.owner !== before.owner ||
          want.repository !== before.repository ||
          want.username !== before.username
        ) {
          return { action: "replace" } as const;
        }
        const forgejo = yield* session(news.forgejo);
        const permission = yield* observe(forgejo, want.owner, want.repository, want.username);
        return permission === want.permission
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: ["owner", "repository", "username"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session: deploy }) {
        const want = yield* desired(news);
        const forgejo = yield* session(news.forgejo);
        const permission = yield* observe(forgejo, want.owner, want.repository, want.username);
        if (permission !== want.permission) {
          const what = noun(want.owner, want.repository, want.username);
          yield* deploy.note(`setting ${what}: ${want.permission}`);
          // Adds the collaborator, or changes its permission.
          yield* forgejo.call(
            `setting ${what}`,
            Repo.repoAddCollaborator({
              owner: want.owner,
              repo: want.repository,
              collaborator: want.username,
              permission: want.permission,
            }),
          );
        }
        const attributes: CollaboratorAttributes = want;
        return attributes;
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        const forgejo = yield* session(olds.forgejo);
        yield* (
          forgejo
            .call(
              `removing ${noun(output.owner, output.repository, output.username)}`,
              Repo.repoDeleteCollaborator({
                owner: output.owner,
                repo: output.repository,
                collaborator: output.username,
              }),
            )
            // The repository, the account or the access is gone already.
            .pipe(Effect.catchTag("ForgejoNotFound", () => Effect.void))
        );
      }),
    });
  }),
);
