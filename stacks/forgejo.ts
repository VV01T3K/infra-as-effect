// Git and CI: Forgejo on zoltan, the runners on ci and deploy but the deploys' own (`stacks/runner.ts`), and the deploys'
// login to OpenBao (`LabForgejo`): after `stacks/access.ts`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/alerts: `discordWebhook`, as for
// `stacks/alerts.ts`.
import * as Alchemy from "alchemy";
import { KeyPairProvider } from "alchemy/KeyPair";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Backups from "../src/Backups/Providers.ts";
import * as Guests from "../src/Guests/index.ts";
import { backupsOn } from "../src/Lab/Core.ts";
import { LabForgejo } from "../src/Lab/Forgejo.ts";
import * as Live from "../src/Lab/Live.ts";
import * as DockerSsh from "../src/providers/Docker/index.ts";
import * as Forgejo from "../src/providers/Forgejo/index.ts";
import * as Host from "../src/providers/Host/index.ts";
import {
  base,
  dockerConfig,
  guests,
  liveLogins,
  openBaoProviders,
  secrets,
  state,
} from "./live.ts";

export default Alchemy.Stack(
  "forgejo",
  {
    providers: Layer.mergeAll(
      Host.providers(),
      DockerSsh.providers(),
      Backups.providers(),
      KeyPairProvider(),
      openBaoProviders,
      Forgejo.providers().pipe(Layer.provide(FetchHttpClient.layer)),
    ).pipe(Layer.provide([liveLogins, dockerConfig]), Layer.orDie),
    state,
    secrets: secrets("services/alerts", ["discordWebhook"]),
  },
  Effect.gen(function* () {
    const { core, access } = yield* base;
    const zoltan = yield* Guests.target("zoltan-engine", guests.zoltan.address);
    const alerts = yield* Config.Redacted("discordWebhook");
    // Nothing returned: no stack takes it, and it has the administrator's login.
    yield* LabForgejo("forgejo", {
      backups: yield* backupsOn(core, "zoltan", zoltan),
      address: guests.zoltan.address,
      name: Live.serviceNames.forgejo,
      access,
      ...Live.forgejo,
      alerts,
      runners: {
        checks: {
          target: yield* Guests.target("ci-engine", guests.ci.address),
          labels: ["debian"],
          capacity: 3,
        },
        deploys: {
          target: yield* Guests.target("deploy-engine", guests.deploy.address),
          address: guests.deploy.address,
        },
      },
      audience: Live.openBaoAddress,
    });
  }).pipe(Effect.orDie),
);
