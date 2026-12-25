/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// What a deploy does with nobody watching (docs/decisions.md, "Deploys run by themselves"), on this computer's Docker
// and with no removal policy, as the live stacks have none.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stack } from "alchemy/Stack";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import * as Data from "../../src/Backups/Data.ts";
import * as Restic from "../../src/Backups/Restic.ts";
import * as Forgejo from "../../src/providers/Forgejo/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import * as Proxmox from "../../src/providers/Proxmox/index.ts";
import * as UniFi from "../../src/providers/UniFi/index.ts";
import * as State from "../../src/State/index.ts";
import type { Target } from "../../src/Target.ts";
import { docker, imageRef, whoamiImage } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";

const { test } = Test.make({ providers: Docker.providers(), sidecar: false });

/** A service with data: its container listens on `port`. */
const service = (port: number) =>
  Effect.gen(function* () {
    const context = yield* Docker.Context("engine", { docker: "host=unix:///var/run/docker.sock" });
    const target: Target = { host: "this computer", context };
    const data = yield* Data.volume("data", { target, backup: Data.exempt("a test's") });
    const app = yield* Docker.Container("app", {
      context,
      image: imageRef(whoamiImage),
      command: ["--port", `${port}`],
      volumes: [{ hostPath: data.volume.name, containerPath: "/data" }],
      start: true,
    });
    return { app: app.name, volume: data.volume.name };
  }).pipe(Effect.orDie);

/** The IDs of the running containers with `volume` mounted. */
const running = (volume: string) =>
  docker(["ps", "--quiet", "--filter", `volume=${volume}`]).pipe(
    Effect.map((ids) => Str.split(Str.trim(ids), "\n")),
  );

test.provider(
  "a deploy replaces a container, and is refused whole when it would remove data",
  (stack) =>
    Effect.gen(function* () {
      const first = yield* stack.deploy(service(8001));
      const before = yield* running(first.volume);
      const second = yield* stack.deploy(service(8002));
      expect(second.volume).toBe(first.volume);
      const after = yield* running(first.volume);
      // The new container alone: the old one is gone, not left beside it on the same data.
      expect(after).toHaveLength(1);
      expect(after).not.toEqual(before);

      const refused: unknown = yield* Effect.flip(stack.deploy(Effect.void));
      expect(refused).toBeInstanceOf(RemovalPolicy.ProtectedResource);
      const still = yield* running(first.volume);
      expect(still).toEqual(after);
    }).pipe(
      // On purpose, it takes two deploys: one that lifts the protection, one that removes.
      Effect.ensuring(
        stack
          .deploy(service(8002).pipe(RemovalPolicy.destroy()))
          .pipe(Effect.andThen(stack.destroy()), Effect.orDie),
      ),
    ),
);

/** All that holds data, or a key nothing can make again. */
const kept = Effect.gen(function* () {
  const host = "machine.example.test";
  const target: Target = { host, context: "default" };
  const backup = Data.exempt("a test's, never deployed");
  yield* Data.volume("volume", { target, backup });
  yield* Data.directory("directory", { host, path: "/srv/data", backup });
  yield* Restic.Repository("restic", {
    host,
    hostKey: "ssh-ed25519 AAAA",
    writers: { app: "ssh-ed25519 AAAA" },
    backup,
  });
  yield* State.StateDatabase("state", { host, backup });
  yield* OpenBao.SecretsMount("kv", { path: "kv", type: "kv-v2" });
  yield* OpenBao.GeneratedSecret("secret", { mount: "kv", path: "app", keys: { value: {} } });
  yield* OpenBao.SshCa("ssh-ca", { mount: "ssh" });
  yield* OpenBao.PkiCa("pki-ca", { mount: "pki", commonName: "A CA", ttl: 3600 });
  yield* Forgejo.Repository("git", {
    forgejo: { url: "https://git.example.test/", username: "a", password: Redacted.make("b") },
    owner: "owner",
    name: "repository",
  });
  yield* Proxmox.LxcGuest("guest", {
    node: "node",
    vmid: 100,
    hostname: "guest",
    template: "local:vztmpl/none.tar.xz",
    memory: 256,
    disk: 1,
    network: { bridge: "vmbr0", address: "dhcp" },
  });
  yield* UniFi.Network("network", { name: "Lab", vlan: 20, address: "10.20.0.1/24" });
});

/** Declaring calls no provider. */
const noProviders = Layer.mergeAll(
  Layer.effect(Docker.Providers, Provider.collection([])),
  Layer.effect(Host.Providers, Provider.collection([])),
  Layer.effect(OpenBao.Providers, Provider.collection([])),
  Layer.effect(Forgejo.Providers, Provider.collection([])),
  Layer.effect(Proxmox.Providers, Provider.collection([])),
  Layer.effect(UniFi.Providers, Provider.collection([])),
);

test(
  "everything that holds data or a key is protected unless the deploy says otherwise",
  Effect.gen(function* () {
    const stack = { name: "kept", stage: "test", resources: {}, bindings: {}, actions: {} };
    const resources = yield* kept.pipe(
      Effect.andThen(Stack.pipe(Effect.map((declared) => declared.resources))),
      Effect.provideService(Stack, stack),
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- only this declaration takes them.
      Effect.provide(noProviders),
    );
    const isProtected = Record.filter(
      resources,
      (resource) => resource.RemovalPolicy === "protect",
    );
    expect(Arr.sort(Record.keys(isProtected), Order.String)).toEqual([
      "directory",
      "git",
      "guest",
      "kv",
      "network",
      "pki-ca",
      "restic/storage",
      "secret",
      "ssh-ca",
      "state/data",
      "state/database",
      "volume",
    ]);
  }),
);
