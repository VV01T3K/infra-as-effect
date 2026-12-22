// The NAS: Samba on nas, its shares in `tank`'s files dataset on torus, which nas bind-mounts. After
// `stacks/access.ts`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/samba, put there by the owner:
// `wojtekPassword`.
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Data from "../src/Backups/Data.ts";
import { Samba } from "../src/Backups/Samba.ts";
import * as Host from "../src/providers/Host/index.ts";
import { guests, liveLogins, secret, state } from "./live.ts";

const [files] = guests.nas.bindMounts;

export default Alchemy.Stack(
  "samba",
  { providers: Host.providers().pipe(Layer.provide(liveLogins)), state },
  Effect.gen(function* () {
    const samba = yield* secret("services/samba", ["wojtekPassword"]);
    yield* Samba("samba", {
      guest: { host: guests.nas.address },
      node: "torus",
      idOffset: 100_000,
      dataset: { node: files.source, guest: files.path },
      users: { wojtek: { uid: 1000, password: samba("wojtekPassword") } },
      shares: { wojtek: { folder: "wojtek", user: "wojtek" } },
      backup: Data.exempt(
        "on tank, the pool that holds the backups: a copy there protects nothing; ZFS snapshots cover mistakes",
      ),
    });
    // The folders are the owner's files: there before this stack, and after it.
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "retain"), Effect.orDie),
);
