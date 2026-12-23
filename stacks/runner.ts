// The runner deploys run on (`LabDeployRunner`), on the guest deploy: after `stacks/forgejo.ts`. A deploy that replaced
// its own runner would stop itself, so in CI the standby runner deploys this stack (docs/decisions.md).
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts).
import * as Alchemy from "alchemy";
import { KeyPairProvider } from "alchemy/KeyPair";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Guests from "../src/Guests/index.ts";
import { LabDeployRunner } from "../src/Lab/Forgejo.ts";
import * as Live from "../src/Lab/Live.ts";
import * as DockerSsh from "../src/providers/Docker/index.ts";
import * as Forgejo from "../src/providers/Forgejo/index.ts";
import * as Host from "../src/providers/Host/index.ts";
import { base, dockerConfig, guests, liveLogins, secrets, state } from "./live.ts";

export default Alchemy.Stack(
  "runner",
  {
    providers: Layer.mergeAll(
      Host.providers(),
      DockerSsh.providers(),
      KeyPairProvider(),
      Forgejo.providers().pipe(Layer.provide(FetchHttpClient.layer)),
    ).pipe(Layer.provide([liveLogins, dockerConfig]), Layer.orDie),
    state,
    // The administrator's, made by `stacks/forgejo.ts`.
    secrets: secrets("services/forgejo", ["adminPassword"]),
  },
  Effect.gen(function* () {
    const { access } = yield* base;
    const password = yield* Config.Redacted("adminPassword");
    const { username } = Live.forgejo.admin;
    const url = `https://${guests.zoltan.address}:3000/`;
    const { ca } = access.certificates;
    yield* LabDeployRunner("deploy-runner", {
      target: yield* Guests.target("deploy-engine", guests.deploy.address),
      forgejo: { connection: { url, username, password, ca }, url, ca },
      repository: Live.forgejo.repository,
      jobImage: Live.forgejo.jobImages.deploys,
    });
  }).pipe(Effect.orDie),
);
