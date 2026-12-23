// Proxmox Datacenter Manager on pdm, one web UI for both machines (`LabPdm`): after `stacks/access.ts` and both
// machines' guests, which made its login on each.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/pdm, put there by the owner:
// `rootPasswordHash`, root's password for the web UI as `openssl passwd -6` prints it.
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Live from "../src/Lab/Live.ts";
import { apiFingerprint, GuestsOutput, LabPdm } from "../src/Lab/Pdm.ts";
import * as Host from "../src/providers/Host/index.ts";
import * as PdmProvider from "../src/providers/Pdm/index.ts";
import { base, guests, liveLogins, openBaoProviders, outputOf, secrets, state } from "./live.ts";

/** How PDM reaches `machine`: the certificate its API shows now, and the login its guests stack made. */
const machine = (name: Live.Machine) =>
  Effect.gen(function* () {
    const { pdm } = yield* outputOf(`guests-${name}`, GuestsOutput);
    return {
      address: Live.machines[name].address,
      fingerprint: yield* apiFingerprint(name),
      token: pdm,
    };
  });

export default Alchemy.Stack(
  "pdm",
  {
    providers: Layer.mergeAll(Host.providers(), PdmProvider.providers(), openBaoProviders).pipe(
      Layer.provide(liveLogins),
    ),
    state,
    secrets: secrets("services/pdm", ["rootPasswordHash"]),
  },
  Effect.gen(function* () {
    const { access } = yield* base;
    const rootPasswordHash = yield* Config.Redacted("rootPasswordHash");
    const machines = yield* Effect.all(
      { torus: machine("torus"), kestrel: machine("kestrel") },
      { concurrency: 1 },
    ).pipe(Effect.provide([state, liveLogins]));
    yield* LabPdm("pdm", {
      host: guests.pdm.address,
      address: guests.pdm.address,
      serverName: Live.serviceNames.pdm,
      access,
      rootPasswordHash,
      machines,
    });
  }).pipe(Effect.orDie),
);
