import * as Repo from "@distilled.cloud/forgejo/repository";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import { moved } from "../../lib/Moved.ts";
import { allPages, type Connection, type Session, session } from "./Client.ts";
import type { Providers } from "./Providers.ts";
import { checkName } from "./Repository.ts";

export interface WebhookProps {
  /** The Forgejo it is on, and the administrator the deploy logs in as. */
  forgejo: Connection;
  /** The repository's owner and name: a `Forgejo.Repository`'s, so the webhook waits for it. Changing either replaces it. */
  owner: string;
  repository: string;
  /** Where Forgejo posts. A secret: whoever has it may post there too. */
  url: Redacted.Redacted;
  /** What it posts about, by Forgejo's names: `action_run_failure`, `push`, … */
  events: ReadonlyArray<string>;
}

export interface WebhookAttributes {
  owner: string;
  repository: string;
  /** Forgejo's ID of it. */
  id: number;
}

/**
 * Messages from a repository to a chat, in Slack's format, which Discord takes at its webhook's URL with `/slack` after
 * it. Forgejo's own format for Discord doesn't work for a webhook made through its API: 17.0.4 saves it without its
 * settings, then fails to send ("meta json").
 *
 * @example
 * ```typescript
 * yield* Forgejo.Webhook("failed-runs", {
 *   forgejo,
 *   owner: infra.owner,
 *   repository: infra.name,
 *   url: Redacted.make(`${Redacted.value(discordWebhook)}/slack`),
 *   events: ["action_run_failure"],
 * });
 * ```
 */
export interface Webhook extends Resource<
  "Forgejo.Webhook",
  WebhookProps,
  WebhookAttributes,
  never,
  Providers
> {}

export const Webhook = Resource<Webhook>("Forgejo.Webhook");

const resourceType = "Forgejo.Webhook";

const noun = (owner: string, repository: string) => `a webhook of ${owner}/${repository}`;

const sorted = (events: ReadonlyArray<string>) => Arr.sort(Arr.dedupe(events), Order.String);

/** The webhook with this ID, or `undefined`. */
const observe = (forgejo: Session, { owner, repository, id }: WebhookAttributes) =>
  forgejo
    .find(
      `reading ${noun(owner, repository)}`,
      allPages(({ page, limit }) => Repo.repoListHooks({ owner, repo: repository, page, limit })),
    )
    .pipe(
      Effect.map((hooks) =>
        Arr.findFirst(hooks ?? [], (hook) => hook.id === id).pipe(Option.getOrUndefined),
      ),
    );

const isAs = (found: Repo.Hook, want: Pick<WebhookProps, "url" | "events">) =>
  found.active &&
  found.type === "slack" &&
  found.url === Redacted.value(want.url) &&
  Arr.join(sorted(found.events ?? []), " ") === Arr.join(sorted(want.events), " ");

export const WebhookProvider = Provider.effect(
  Webhook,
  Effect.sync(() =>
    Webhook.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["owner", "repository", "id"],

      // Only one this resource made: a webhook has no name to find it by.
      read: Effect.fn(function* ({ olds, output }) {
        if (output === undefined) return undefined;
        const forgejo = yield* session(olds.forgejo);
        const found = yield* observe(forgejo, output);
        return found === undefined ? undefined : output;
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        const before = output ?? olds;
        if (moved({ news, before, keys: ["owner", "repository"] })) {
          return { action: "replace" } as const;
        }
        if (!isResolved(news) || output === undefined) return undefined;
        const forgejo = yield* session(news.forgejo);
        const found = yield* observe(forgejo, output);
        return found !== undefined && isAs(found, news)
          ? ({ action: "noop" } as const)
          : ({ action: "update" } as const);
      }),

      reconcile: Effect.fn(function* ({ news, output, session: deploy }) {
        const owner = yield* checkName({ resourceType, prop: "owner", value: news.owner });
        const repository = yield* checkName({
          resourceType,
          prop: "repository",
          value: news.repository,
        });
        const forgejo = yield* session(news.forgejo);
        const settings = {
          owner,
          repo: repository,
          active: true,
          events: [...news.events],
          // Slack's format needs a channel; Discord posts to the webhook's own.
          config: {
            url: Redacted.value(news.url),
            content_type: "json",
            channel: "#alerts",
            username: "Forgejo",
          },
        };
        const what = noun(owner, repository);
        const found = output === undefined ? undefined : yield* observe(forgejo, output);
        if (output !== undefined && found !== undefined) {
          if (isAs(found, news)) return output;
          yield* deploy.note(`changing ${what}`);
          yield* forgejo.call(
            `changing ${what}`,
            Repo.repoEditHook({ ...settings, id: output.id }),
          );
          return output;
        }
        yield* deploy.note(`creating ${what}`);
        const made = yield* forgejo.call(
          `creating ${what}`,
          Repo.repoCreateHook({ ...settings, type: "slack" }),
        );
        const attributes: WebhookAttributes = { owner, repository, id: made.id };
        return attributes;
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        const forgejo = yield* session(olds.forgejo);
        const { owner, repository, id } = output;
        yield* (
          forgejo
            .call(
              `removing ${noun(owner, repository)}`,
              Repo.repoDeleteHook({ owner, repo: repository, id }),
            )
            // The repository or the webhook is gone already.
            .pipe(Effect.catchTag("ForgejoNotFound", () => Effect.void))
        );
      }),
    }),
  ),
);
