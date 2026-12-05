// Forgejo.Repository: a Git repository, owned by a user or an organization.
import * as Admin from "@distilled.cloud/forgejo/admin";
import * as Repo from "@distilled.cloud/forgejo/repository";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { type Connection, session } from "./Client.ts";
import { ForgejoRequestFailed, InvalidForgejoProps } from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface RepositoryProps {
  /** The Forgejo it is on, and the administrator the deploy logs in as. */
  forgejo: Connection;
  /** The user or organization that owns it. Changing it replaces the repository, deleting the old one. */
  owner: string;
  /** Its name. Changing it replaces the repository, deleting the old one. */
  name: string;
  /** @default true */
  private?: boolean;
  /** @default "" */
  description?: string;
  /** @default "main" */
  defaultBranch?: string;
}

export interface RepositoryAttributes {
  owner: string;
  name: string;
  /** Forgejo's ID: Forgejo Actions' ID tokens name it (`repository_id`), so a login can be bound to it. */
  id: number;
  /** `https://<forgejo>/<owner>/<name>.git`. */
  cloneUrl: string;
}

/**
 * A repository. Each deploy reads it and sets what differs (private, description, default branch), someone's change
 * by hand included. A new one is empty: its first push makes the default branch. Removing the resource deletes the
 * repository with everything in it.
 *
 * A repository that exists before its first deploy is taken over only with `adopt(true)` or `--adopt`.
 *
 * @example
 * ```typescript
 * const infra = yield* Forgejo.Repository("infra", { forgejo, owner: "voitech", name: "infra-as-effect" });
 * ```
 */
export interface Repository extends Resource<
  "Forgejo.Repository",
  RepositoryProps,
  RepositoryAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Repository = Resource<Repository>("Forgejo.Repository");

const resourceType = "Forgejo.Repository";

/** A user, organization or repository name, as Forgejo allows them. */
export const validName = /^[A-Za-z0-9_.-]+$/;

export const checkName = (options: {
  readonly resourceType: string;
  readonly prop: string;
  readonly value: string;
}) =>
  validName.test(options.value) && options.value !== "." && options.value !== ".."
    ? Effect.succeed(options.value)
    : Effect.fail(
        InvalidForgejoProps.make({
          resourceType: options.resourceType,
          prop: options.prop,
          reason: `"${options.value}" is not a name Forgejo takes (letters, digits, _ . -)`,
        }),
      );

const desired = Effect.fnUntraced(function* (props: RepositoryProps) {
  const owner = yield* checkName({ resourceType, prop: "owner", value: props.owner });
  const name = yield* checkName({ resourceType, prop: "name", value: props.name });
  return {
    owner,
    name,
    private: props.private ?? true,
    description: props.description ?? "",
    defaultBranch: props.defaultBranch ?? "main",
  };
});

type Desired = Effect.Success<ReturnType<typeof desired>>;

/** Whether the repository as Forgejo reads it differs from `want`. */
const differs = (found: Repo.Repository, want: Desired) =>
  found.private !== want.private ||
  (found.description ?? "") !== want.description ||
  found.default_branch !== want.defaultBranch;

const at = (owner: string, name: string) => `repository ${owner}/${name}`;

const attributesOf = (
  found: Repo.Repository,
  owner: string,
  name: string,
): RepositoryAttributes => ({
  owner,
  name,
  id: found.id,
  cloneUrl: found.clone_url,
});

export const RepositoryProvider = Provider.effect(
  Repository,
  Effect.gen(function* () {
    return Repository.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["owner", "name", "id"],

      read: Effect.fn(function* ({ olds, output }) {
        const { owner, name } = output ?? olds;
        const forgejo = yield* session(olds.forgejo);
        const found = yield* forgejo.find(
          `reading ${at(owner, name)}`,
          Repo.getRepo({ owner, repo: name }),
        );
        if (found === undefined) return undefined;
        const attributes = attributesOf(found, owner, name);
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desired(news);
        const before = output ?? olds;
        if (want.owner !== before.owner || want.name !== before.name) {
          return { action: "replace" } as const;
        }
        const forgejo = yield* session(news.forgejo);
        const found = yield* forgejo.find(
          `reading ${at(want.owner, want.name)}`,
          Repo.getRepo({ owner: want.owner, repo: want.name }),
        );
        // Gone, made again under the same name, or changed.
        return found === undefined || found.id !== output?.id || differs(found, want)
          ? ({ action: "update", stables: ["owner", "name"] } as const)
          : ({ action: "noop" } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session: deploy }) {
        const want = yield* desired(news);
        const forgejo = yield* session(news.forgejo);
        const read = forgejo.find(
          `reading ${at(want.owner, want.name)}`,
          Repo.getRepo({ owner: want.owner, repo: want.name }),
        );
        const observed = yield* read;
        if (observed === undefined) {
          yield* deploy.note(`creating ${at(want.owner, want.name)}`);
          yield* forgejo.call(
            `creating ${at(want.owner, want.name)}`,
            Admin.adminCreateRepo({
              username: want.owner,
              name: want.name,
              private: want.private,
              description: want.description,
              default_branch: want.defaultBranch,
              auto_init: false,
            }),
          );
        } else if (differs(observed, want)) {
          yield* deploy.note(`changing ${at(want.owner, want.name)}`);
          yield* forgejo.call(
            `changing ${at(want.owner, want.name)}`,
            Repo.editRepo({
              owner: want.owner,
              repo: want.name,
              private: want.private,
              description: want.description,
              default_branch: want.defaultBranch,
            }),
          );
        }
        const found = yield* read;
        if (found === undefined) {
          return yield* ForgejoRequestFailed.make({
            url: forgejo.url,
            operation: `creating ${at(want.owner, want.name)}`,
            reason: "it is not there after it was made",
          });
        }
        return attributesOf(found, want.owner, want.name);
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        const forgejo = yield* session(olds.forgejo);
        const found = yield* forgejo.find(
          `reading ${at(output.owner, output.name)}`,
          Repo.getRepo({ owner: output.owner, repo: output.name }),
        );
        // Only the repository this resource made or adopted: one made again under the name since is someone else's.
        if (found === undefined || found.id !== output.id) return;
        yield* forgejo
          .call(
            `deleting ${at(output.owner, output.name)}`,
            Repo.deleteRepo({ owner: output.owner, repo: output.name }),
          )
          .pipe(Effect.catchTag("ForgejoNotFound", () => Effect.void));
      }),
    });
  }),
);
