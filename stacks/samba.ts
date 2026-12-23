// The NAS: Samba on nas, its shares in `tank`'s files dataset on torus, which nas bind-mounts. After
// `stacks/access.ts`.
//
// Environment: BAO_ADDR and BAO_TOKEN (stacks/live.ts). In OpenBao's kv/services/samba, put there by the owner:
// `wojtekPassword`.
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Data from "../src/Backups/Data.ts";
import { Samba } from "../src/Backups/Samba.ts";
import * as Host from "../src/providers/Host/index.ts";
import { guests, liveLogins, secrets, state } from "./live.ts";

const [files] = guests.nas.bindMounts;

export default Alchemy.Stack(
  "samba",
  {
    providers: Host.providers().pipe(Layer.provide(liveLogins)),
    state,
    secrets: secrets("services/samba", ["wojtekPassword"]),
  },
  Effect.gen(function* () {
    const wojtekPassword = yield* Config.Redacted("wojtekPassword");
    yield* Samba("samba", {
      guest: { host: guests.nas.address },
      node: "torus",
      idOffset: 100_000,
      dataset: { node: files.source, guest: files.path },
      users: { wojtek: { uid: 1000, password: wojtekPassword } },
      shares: { wojtek: { folder: "wojtek", user: "wojtek" } },
      backup: Data.exempt(
        "on tank, the pool that holds the backups: a copy there protects nothing; ZFS snapshots cover mistakes",
      ),
    });
    // The share folders are the owner's files, there before this stack: taken over.
  }).pipe(adopt(true), Effect.orDie),
);
