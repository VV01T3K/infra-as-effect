// Proxmox.Lxc local, in the dev stage: `alchemy dev` runs the same resources on dev-guest containers on this
// computer's Docker. The guests have no network (`none`), search no domain and publish no ports.
import * as Test from "@alchemy.run/test/Bun";
import * as Proxmox from "@distilled.cloud/proxmox";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";
import { tags } from "../../../src/providers/Proxmox/Config.ts";
import * as ProxmoxLxc from "../../../src/providers/Proxmox/index.ts";
import {
  containerName,
  LocalNode,
  LocalNodeOptions,
} from "../../../src/providers/Proxmox/Local.ts";
import { ProxmoxNode } from "../../../src/providers/Proxmox/Node.ts";
import { type Environment, scenarios } from "./scenarios.ts";

// Container names carry the node: one per worktree and test process, so parallel runs never share a guest.
const node = `dev${(Hash.string(import.meta.dirname) >>> 0).toString(16)}${process.pid.toString(16)}`;

/** Paths the local token is denied; the tests change it. */
const denied = Ref.makeUnsafe<ReadonlyArray<string>>([]);

const { test, beforeAll, afterAll } = Test.make({
  providers: ProxmoxLxc.providers().pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(LocalNodeOptions, { network: "none", denied: Ref.get(denied) }),
        // The local providers never call Proxmox VE.
        Layer.succeed(Proxmox.Credentials, Effect.die("the dev stage has no Proxmox VE")),
      ),
    ),
  ),
  dev: true,
  sidecar: false,
});

const Inspected = Schema.Struct({
  State: Schema.Struct({ Running: Schema.Boolean, Pid: Schema.Int }),
  HostConfig: Schema.Struct({ Memory: Schema.Int }),
});

const ConfigFile = Schema.Struct({ config: Schema.Record(Schema.String, Schema.String) });

const docker = (args: ReadonlyArray<string>) => Process.exec("docker", args);

const environment = beforeAll(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const outside = yield* Layer.build(LocalNode).pipe(
      Effect.map((context) => Context.get(context, ProxmoxNode)),
    );
    const env: Environment = {
      node,
      template: "local:vztmpl/dev-guest",
      bridge: "vmbr0",
      // The guests have no network here: no address to reach, and never the lab one their props set.
      address: () => undefined,
      outside,
      observe: (vmid) =>
        Effect.gen(function* () {
          const name = containerName({ node, vmid });
          const inspected = yield* docker(["inspect", "--format", "{{json .}}", name]);
          if (inspected.exitCode !== 0) return undefined;
          const container = yield* Schema.decodeEffect(Schema.fromJsonString(Inspected))(
            Str.trim(inspected.stdout),
          );
          const running = container.State.Running;
          const hostname = running ? yield* docker(["exec", name, "hostname"]) : undefined;
          const file = running
            ? yield* docker(["exec", name, "cat", "/etc/pve-lxc.json"])
            : undefined;
          const config =
            file === undefined
              ? {}
              : (yield* Schema.decodeEffect(Schema.fromJsonString(ConfigFile))(file.stdout)).config;
          return {
            running,
            pid: running ? container.State.Pid : undefined,
            memory: container.HostConfig.Memory / 1024 / 1024,
            hostname: Str.trim(hostname?.stdout ?? ""),
            tags: tags(config),
          };
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      denyGuest: (vmid) => Ref.set(denied, [`/vms/${vmid}`]),
      denyAll: Ref.set(denied, ["/vms", "/storage", "/sdn/zones/localnetwork"]),
      allowAll: Ref.set(denied, []),
    };
    return env;
  }),
  { timeout: 300_000 },
);

// Whatever a failed test left behind: every guest container of this run's node.
afterAll(
  Effect.gen(function* () {
    const left = yield* docker([
      "ps",
      "--all",
      "--quiet",
      "--filter",
      `label=infra-as-effect.proxmox.node=${node}`,
    ]);
    const ids = Arr.filter(Str.split(Str.trim(left.stdout), /\s+/), Str.isNonEmpty);
    if (ids.length > 0) yield* docker(["rm", "--force", "--volumes", ...ids]);
  }),
);

scenarios({
  test,
  environment,
  vmids: {
    lifecycle: 200,
    live: 201,
    adopt: 202,
    forbidden: 203,
    replace: 204,
    retain: 206,
    privileges: 207,
    mounts: 208,
    adoptRestart: 209,
    pending: 210,
    pendingMounts: 211,
  },
  timeout: 120_000,
});
