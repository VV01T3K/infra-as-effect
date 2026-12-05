import * as Provider from "alchemy/Provider";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { AccessToken, AccessTokenProvider } from "./AccessToken.ts";
import { Collaborator, CollaboratorProvider } from "./Collaborator.ts";
import { Instance, InstanceProvider } from "./Instance.ts";
import { Repository, RepositoryProvider } from "./Repository.ts";
import { Runner, RunnerProvider } from "./Runner.ts";
import { User, UserProvider } from "./User.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Forgejo") {}

/**
 * Registers the Forgejo resource providers. Each resource names the Forgejo it is on and the administrator to log in
 * as in its props (`Connection`), and calls Forgejo's API with Bun's fetch: the same implementation for the lab's
 * Forgejo and for one in a dev guest.
 */
export const providers = Layer.effect(
  Providers,
  Provider.collection([Instance, User, Repository, Collaborator, AccessToken, Runner]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      InstanceProvider,
      UserProvider,
      RepositoryProvider,
      CollaboratorProvider,
      AccessTokenProvider,
      RunnerProvider,
    ),
  ),
  Layer.provide(FetchHttpClient.layer),
);
