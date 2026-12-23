import { Retry } from "@distilled.cloud/forgejo/Retry";
import * as DeployRetry from "alchemy/DeployRetry";
import * as Provider from "alchemy/Provider";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { AccessToken, AccessTokenProvider } from "./AccessToken.ts";
import { Collaborator, CollaboratorProvider } from "./Collaborator.ts";
import { Instance, InstanceProvider } from "./Instance.ts";
import { Repository, RepositoryProvider } from "./Repository.ts";
import { Runner, RunnerProvider } from "./Runner.ts";
import { User, UserProvider } from "./User.ts";
import { Webhook, WebhookProvider } from "./Webhook.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Forgejo") {}

/** Registers the Forgejo providers. Each resource names its Forgejo and administrator in its props (`Connection`). */
export const providers = () =>
  Layer.effect(
    Providers,
    Provider.collection([Instance, User, Repository, Collaborator, AccessToken, Runner, Webhook]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        InstanceProvider,
        UserProvider,
        RepositoryProvider,
        CollaboratorProvider,
        AccessTokenProvider,
        RunnerProvider,
        WebhookProvider,
      ),
    ),
    Layer.provide(FetchHttpClient.layer),
    // Merged: the calls run in the stack's context.
    Layer.provideMerge(Layer.succeed(Retry, DeployRetry.policy)),
  );
