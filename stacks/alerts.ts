// Discord alerts (`LabAlerts`): the disks of both Proxmox machines, and failed backups. After `stacks/access.ts`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/alerts, put there by the owner:
// `discordWebhook`, the channel's webhook URL.
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { LabAlerts } from "../src/Lab/Alerts.ts";
import * as Host from "../src/providers/Host/index.ts";
import { guests, liveLogins, secrets, state } from "./live.ts";

export default Alchemy.Stack(
  "alerts",
  {
    providers: Host.providers().pipe(Layer.provide(liveLogins)),
    state,
    secrets: secrets("services/alerts", ["discordWebhook"]),
  },
  Effect.gen(function* () {
    const discordWebhook = yield* Config.Redacted("discordWebhook");
    yield* LabAlerts("alerts", {
      webhook: discordWebhook,
      // `tank` is on torus.
      machines: { torus: { zfs: true }, kestrel: { zfs: false } },
      // `Core`'s writers.
      guests: {
        zoltan: guests.zoltan.address,
        engi: guests.engi.address,
        mantis: guests.mantis.address,
      },
    });
  }).pipe(Effect.orDie),
);
