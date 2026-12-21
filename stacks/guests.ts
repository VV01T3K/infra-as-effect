// A live Proxmox machine's guests, as a stack of their own: each machine has its own API (docs/plan.md).
// `alchemy plan stacks/<machine>.ts` reads the machine and logs in nowhere; `alchemy deploy` makes the guests.
//
// Environment: PROXMOX_TOKEN_ID and PROXMOX_TOKEN_SECRET, the machine's API token (read-only is enough for a plan).
//
// Logins (docs/decisions.md, "Access and secrets"): the run makes a temporary SSH CA and logs in to the machine and
// its guests only with its certificates. A machine that refuses them gets the script to trust that CA written to a
// file, with the command the owner runs once with a YubiKey; the run waits until the machine takes its certificate.
import * as PveApi from "@distilled.cloud/proxmox";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import { bootstrapLogins } from "../src/Lab/BootstrapLogins.ts";
import { type LabGuest, LabGuests } from "../src/Lab/Guests.ts";
import * as Live from "../src/Lab/Live.ts";
import * as Host from "../src/providers/Host/index.ts";
import * as Proxmox from "../src/providers/Proxmox/index.ts";

/** The machine's API, with the token from the environment, its certificate checked against the machine's own CA. */
const api = (machine: Live.Machine) =>
  Layer.mergeAll(
    Layer.succeed(
      PveApi.Credentials,
      Effect.gen(function* () {
        return {
          endpoint: `https://${Live.machines[machine].address}:8006/api2/json`,
          tokenId: yield* Config.Redacted("PROXMOX_TOKEN_ID"),
          tokenSecret: yield* Config.Redacted("PROXMOX_TOKEN_SECRET"),
        };
      }).pipe(Effect.orDie),
    ),
    Layer.succeed(FetchHttpClient.RequestInit, apiInit(machine)),
    FetchHttpClient.layer,
  );

/** Fetch options trusting only the machine's own CA for its API. */
const apiInit = (machine: Live.Machine): BunFetchRequestInit => ({
  tls: { ca: Live.machines[machine].apiCa },
});

/** The guests stack of `machine`: every guest on it, with its first build's DNS server (docs/decisions.md). */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an entry point's stack: (machine, guests) only.
export const guestsStack = <const Name extends string>(
  machine: Live.Machine,
  guests: { readonly [N in Name]: LabGuest },
) =>
  Alchemy.Stack(
    `guests-${machine}`,
    {
      providers: Layer.mergeAll(Proxmox.providers(), Proxmox.sshProviders(), Host.providers()).pipe(
        Layer.provide(
          Layer.mergeAll(
            api(machine),
            bootstrapLogins({
              machine,
              address: Live.machines[machine].address,
              hostKey: Live.machines[machine].hostKey,
              guests: Arr.flatMap(Record.toEntries(guests), ([name, guest]) => [
                guest.address,
                name,
              ]),
            }),
          ),
        ),
      ),
      state: Alchemy.localState(),
    },
    LabGuests("guests", {
      node: machine,
      templates: Live.templates,
      network: { ...Live.networks.infra, nameservers: Live.nameservers.bootstrap },
      guests,
    }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "retain")),
  );
