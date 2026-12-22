// OpenBao's SSH CAs, the Proxmox machines' trust in them, and what every service builds on in OpenBao (`Access`): after
// `stacks/core.ts`, once OpenBao has its data back.
//
// Environment: BAO_ADDR and BAO_TOKEN, and a CA for the logins (stacks/live.ts).
import * as Alchemy from "alchemy";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import { Access } from "../src/Lab/Access.ts";
import * as Live from "../src/Lab/Live.ts";
import { openBao } from "../src/Lab/Logins.ts";
import * as Host from "../src/providers/Host/index.ts";
import * as OpenBao from "../src/providers/OpenBao/index.ts";
import { guestNames, liveLogins, openbao, state } from "./live.ts";

export default Alchemy.Stack(
  "access",
  {
    providers: Layer.mergeAll(
      Host.providers().pipe(Layer.provide(liveLogins)),
      OpenBao.providers().pipe(Layer.provide([openBao, FetchHttpClient.layer])),
    ),
    state,
  },
  Access("access", {
    openbao: { directory: openbao.directory, host: openbao.server.host },
    machines: Record.keys(Live.machines),
    guests: guestNames,
    services: Record.values(Live.serviceNames),
  }),
);
