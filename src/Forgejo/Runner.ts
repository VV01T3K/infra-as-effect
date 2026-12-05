// Forgejo.Runner: a Forgejo Actions runner registered through Forgejo's API, which hands out the runner's ID and
// token. Nothing is copied from Forgejo's pages by hand, and no shared secret is kept for it.
import * as Admin from "@distilled.cloud/forgejo/admin";
import * as Repo from "@distilled.cloud/forgejo/repository";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { type Connection, type Session, session } from "./Client.ts";
import { ForgejoRequestFailed, InvalidForgejoProps } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { checkName } from "./Repository.ts";

/** Whose jobs the runner takes: every repository's, or one repository's only. */
export type RunnerScope =
  | { readonly kind: "instance" }
  | { readonly kind: "repository"; readonly owner: string; readonly repository: string };

export interface RunnerProps {
  /** The Forgejo it is on, and the administrator the deploy logs in as. */
  forgejo: Connection;
  /** Changing it replaces the runner (a new ID and token). */
  scope: RunnerScope;
  /** Shown in Forgejo; not unique. Changing it replaces the runner. */
  name: string;
  /** @default "" */
  description?: string;
}

export interface RunnerAttributes {
  scope: RunnerScope;
  /** Forgejo's ID of the runner. */
  id: number;
  /** What the runner connects as, with `token`. */
  uuid: string;
  /** Forgejo shows it only once, when it registers the runner: kept here, sealed in state like every secret. */
  token: Redacted.Redacted;
}

/**
 * A runner's registration: Forgejo makes its ID and token, which the runner's configuration names (the
 * `ForgejoRunner` component). The jobs it takes are those whose `runs-on` names one of the labels the runner declares
 * when it connects, from `scope`. Each deploy checks the registration is still there and registers again if it is
 * not, which gives a new token. Forgejo cannot change a runner, so a new name, description or scope replaces it.
 * Removing the resource removes the runner from Forgejo.
 *
 * @example
 * ```typescript
 * const deploy = yield* Forgejo.Runner("deploy", {
 *   forgejo,
 *   scope: { kind: "repository", owner: infra.owner, repository: infra.name },
 *   name: "deploy",
 * });
 * ```
 */
export interface Runner extends Resource<
  "Forgejo.Runner",
  RunnerProps,
  RunnerAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Runner = Resource<Runner>("Forgejo.Runner");

const resourceType = "Forgejo.Runner";

const desired = Effect.fnUntraced(function* (props: RunnerProps) {
  if (props.scope.kind === "repository") {
    yield* checkName({ resourceType, prop: "scope.owner", value: props.scope.owner });
    yield* checkName({ resourceType, prop: "scope.repository", value: props.scope.repository });
  }
  if (props.name === "" || /\s/.test(props.name)) {
    return yield* InvalidForgejoProps.make({
      resourceType,
      prop: "name",
      reason: `"${props.name}" is not a runner name (no spaces, not empty)`,
    });
  }
  return { scope: props.scope, name: props.name, description: props.description ?? "" };
});

const scopeNoun = (scope: RunnerScope) =>
  scope.kind === "instance" ? "the instance" : `${scope.owner}/${scope.repository}`;

const sameScope = (a: RunnerScope, b: RunnerScope) =>
  a.kind === "instance"
    ? b.kind === "instance"
    : b.kind === "repository" && a.owner === b.owner && a.repository === b.repository;

/** Whether the runner `id` is registered in `scope`. */
const exists = (forgejo: Session, scope: RunnerScope, id: number) => {
  const operation = `reading runner ${id} of ${scopeNoun(scope)}`;
  const runner_id = String(id);
  const found =
    scope.kind === "instance"
      ? forgejo.find(operation, Admin.getAdminRunner({ runner_id }))
      : forgejo.find(
          operation,
          Repo.getRepoRunner({ owner: scope.owner, repo: scope.repository, runner_id }),
        );
  return found.pipe(Effect.map((runner) => runner !== undefined));
};

export const RunnerProvider = Provider.effect(
  Runner,
  Effect.gen(function* () {
    return Runner.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["scope"],

      // Only a registration this resource made: one found without state has a token nobody here knows.
      read: Effect.fn(function* ({ olds, output }) {
        if (output === undefined) return undefined;
        const forgejo = yield* session(olds.forgejo);
        return (yield* exists(forgejo, output.scope, output.id)) ? output : undefined;
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desired(news);
        if (
          !sameScope(want.scope, output?.scope ?? olds.scope) ||
          want.name !== olds.name ||
          want.description !== (olds.description ?? "")
        ) {
          return { action: "replace" } as const;
        }
        const forgejo = yield* session(news.forgejo);
        return output !== undefined && (yield* exists(forgejo, output.scope, output.id))
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: ["scope"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, output, session: deploy }) {
        const want = yield* desired(news);
        const forgejo = yield* session(news.forgejo);
        if (
          output !== undefined &&
          sameScope(output.scope, want.scope) &&
          (yield* exists(forgejo, output.scope, output.id))
        ) {
          return output;
        }
        const operation = `registering runner ${want.name} for ${scopeNoun(want.scope)}`;
        yield* deploy.note(operation);
        const body = { name: want.name, description: want.description };
        const made =
          want.scope.kind === "instance"
            ? yield* forgejo.call(operation, Admin.registerAdminRunner(body))
            : yield* forgejo.call(
                operation,
                Repo.registerRepoRunner({
                  owner: want.scope.owner,
                  repo: want.scope.repository,
                  ...body,
                }),
              );
        if (made.id === undefined || made.uuid === undefined || made.token === undefined) {
          return yield* ForgejoRequestFailed.make({
            url: forgejo.url,
            operation,
            reason: "the answer lacks the runner's id, uuid or token",
          });
        }
        const attributes: RunnerAttributes = {
          scope: want.scope,
          id: made.id,
          uuid: made.uuid,
          token: Redacted.isRedacted(made.token) ? made.token : Redacted.make(made.token),
        };
        return attributes;
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        const forgejo = yield* session(olds.forgejo);
        const operation = `removing runner ${output.id} of ${scopeNoun(output.scope)}`;
        const runner_id = String(output.id);
        const removed =
          output.scope.kind === "instance"
            ? forgejo.call(operation, Admin.deleteAdminRunner({ runner_id }))
            : forgejo.call(
                operation,
                Repo.deleteRepoRunner({
                  owner: output.scope.owner,
                  repo: output.scope.repository,
                  runner_id,
                }),
              );
        // The runner, or its repository, is gone already.
        yield* removed.pipe(Effect.catchTag("ForgejoNotFound", () => Effect.void));
      }),
    });
  }),
);
