/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as DockerSsh from "../../src/Docker/index.ts";
import * as Process from "../../src/Process.ts";
import { CertificateAuthority } from "../../src/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/Ssh/SshClient.ts";
import * as Dev from "../../src/Stages/Dev.ts";

// The stage starts in `beforeAll`, after the providers are declared: they wait for its login and Docker config.
const signedLogin = Deferred.makeUnsafe<Options>();
const unsignedLogin = Deferred.makeUnsafe<Options>();
// The contexts the tests create go to a Docker config of their own, not this computer's ~/.docker.
const dockerConfig = Deferred.makeUnsafe<string>();

const providersFor = (
  login: Deferred.Deferred<Options>,
  environment: Readonly<Record<string, string>> = {},
) =>
  DockerSsh.providers.pipe(
    Layer.provide(
      Layer.effect(SshClient, Deferred.await(login).pipe(Effect.flatMap(SshClient.make))),
    ),
    Layer.provide(
      Layer.effect(
        DockerEnvironment,
        Deferred.await(dockerConfig).pipe(
          Effect.map((directory) => ({ ...environment, DOCKER_CONFIG: directory })),
        ),
      ),
    ),
    Layer.orDie,
  );

const { test, beforeAll } = Test.make({ providers: providersFor(signedLogin) });
// The same providers, logging in with a key that has no certificate.
const unsigned = Test.make({ providers: providersFor(unsignedLogin) });
// The same providers in an environment that selects the guest's engine (`DOCKER_CONTEXT`), as a shell may.
const selected = Test.make({
  providers: providersFor(signedLogin, { DOCKER_CONTEXT: "selected" }),
});
/** The guest's address, once the stage runs. */
const guestAddress = Deferred.makeUnsafe<string>();
// The same providers in an environment whose default engine is the guest's (`DOCKER_HOST`).
const elsewhere = Test.make({
  providers: DockerSsh.providers.pipe(
    Layer.provide(
      Layer.effect(SshClient, Deferred.await(signedLogin).pipe(Effect.flatMap(SshClient.make))),
    ),
    Layer.provide(
      Layer.effect(
        DockerEnvironment,
        Effect.all([Deferred.await(dockerConfig), Deferred.await(guestAddress)], {
          concurrency: 2,
        }).pipe(
          Effect.map(([directory, address]) => ({
            DOCKER_CONFIG: directory,
            DOCKER_HOST: `ssh://root@${address}`,
          })),
        ),
      ),
    ),
    Layer.orDie,
  ),
});

/** The guests' base image, which the dev stage has just built from: on this computer, no pull needed. */
const base =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";

/**
 * An image of a tiny HTTP server answering `$MESSAGE` on port 8080, distinct per `variant`. Variants name the run's
 * guest: identical builds share an image id, and a parallel run removing its image would remove this one. The shell
 * runs as PID 1, which ignores SIGTERM without a handler, so it traps it to stop at once instead of after Docker's
 * 10 s grace; `nc` runs in the background so `wait` lets the trap fire while it listens.
 */
const serverDockerfile = (variant: string) => `FROM ${base}
LABEL infra-as-effect.test=${variant}
CMD ["sh", "-c", "trap 'exit 0' TERM; while true; do printf 'HTTP/1.0 200 OK\\\\r\\\\n\\\\r\\\\n%s\\\\n' \\"$MESSAGE\\" | nc -l -p 8080 > /dev/null & wait $!; done"]
`;

/** Builds the server's image for `variant` on this computer, untagged; removes it with the scope. */
const buildServer = (variant: string) =>
  Effect.acquireRelease(
    Process.run("docker", ["build", "--quiet", "-"], { stdin: serverDockerfile(variant) }).pipe(
      Effect.map(Str.trim),
    ),
    (id) => Process.run("docker", ["image", "rm", id]).pipe(Effect.orDie),
  );

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Dev.make({ guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(signedLogin, { identity, knownHosts: stage.knownHosts, user: "root" });
    yield* Deferred.succeed(guestAddress, guest.address);
    yield* Deferred.succeed(unsignedLogin, {
      identity: { key: identity.key, certificate: `${identity.key}-missing-cert.pub` },
      knownHosts: stage.knownHosts,
      user: "root",
    });
    const config = yield* fs.makeTempDirectoryScoped({ prefix: "iae-docker-config-" });
    yield* Deferred.succeed(dockerConfig, config);

    // Two versions of the server's image on this computer, untagged, removed with the fixture.
    const images = yield* Effect.all(
      { v1: buildServer(`${guest.name}-v1`), v2: buildServer(`${guest.name}-v2`) },
      { concurrency: 2 },
    );
    return { guest, images };
  }),
  { timeout: 300_000 },
);

/** Runs `script` in the guest without SSH: what the tests observe does not go through the provider's transport. */
const inGuest = (guest: Dev.Guest, script: string) =>
  Process.run("docker", ["exec", guest.name, "sh", "-c", script]).pipe(Effect.map(Str.trim));

/** What the server answers on the guest's port 8080, from inside the guest; retried while it starts. */
const answer = (guest: Dev.Guest) =>
  inGuest(guest, "wget -q -O - -T 2 http://127.0.0.1:8080/").pipe(
    Effect.retry({
      schedule: Schedule.spaced("250 millis").pipe(Schedule.upTo({ duration: "20 seconds" })),
    }),
  );

/** Every planned action, by logical id; deletions included. */
const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

/** The server in the guest: its engine, a network, its image loaded from this computer, and its container. */
const server = (guest: Dev.Guest, options: { readonly image: string; readonly message: string }) =>
  Effect.gen(function* () {
    const engine = yield* Docker.Context("engine", { docker: `host=ssh://root@${guest.address}` });
    const network = yield* Docker.Network("network", { context: engine });
    const image = yield* DockerSsh.LoadedImage("image", { image: options.image, context: engine });
    const container = yield* Docker.Container("server", {
      context: engine,
      image,
      environment: { MESSAGE: options.message },
      networks: [{ name: network.name }],
      ports: [{ external: 8080, internal: 8080 }],
      dnsSearch: ["."],
      start: true,
    });
    return { network: network.name, image: image.imageRef, container: container.id };
  });

/** What the guest's Docker holds, read inside the guest. */
const guestDocker = (guest: Dev.Guest) =>
  Effect.all(
    {
      containers: inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      networks: inGuest(guest, "docker network ls --filter type=custom --format '{{.Name}}'"),
      images: inGuest(guest, "docker images -a -q --no-trunc"),
    },
    { concurrency: 1 },
  );

test.provider(
  "a container deploys into a guest over SSH from an image loaded there, plans nothing the second time, is replaced on a change and leaves nothing when destroyed",
  (stack) =>
    Effect.gen(function* () {
      const { guest, images } = yield* fixture;
      yield* stack.destroy();
      const before = yield* guestDocker(guest);
      expect(before).toEqual({ containers: "", networks: "", images: "" });

      const first = yield* stack.deploy(server(guest, { image: images.v1, message: "hello" }));
      const hello = yield* answer(guest);
      expect(hello).toBe("hello");
      const deployed = yield* guestDocker(guest);
      expect(deployed.containers).not.toBe("");
      expect(deployed.networks).toBe(first.network);
      // The image was copied, not rebuilt or pulled: the guest holds the same image id.
      expect(deployed.images).toBe(images.v1);
      // After the deploy, one SSH connection to the guest stays open: the master its Docker commands went over.
      const connections = yield* inGuest(
        guest,
        `netstat -tn | awk '$4 ~ /:22$/ && $6 == "ESTABLISHED"' | wc -l`,
      );
      expect(connections).toBe("1");

      // Nothing changed: every resource plans a noop.
      const again = yield* stack.plan(server(guest, { image: images.v1, message: "hello" }));
      expect(actions(again)).toEqual({
        engine: "noop",
        network: "noop",
        image: "noop",
        server: "noop",
      });

      // A new environment replaces the container.
      const changed = yield* stack.plan(server(guest, { image: images.v1, message: "changed" }));
      expect(actions(changed)).toEqual({
        engine: "noop",
        network: "noop",
        image: "noop",
        server: "replace",
      });
      const second = yield* stack.deploy(server(guest, { image: images.v1, message: "changed" }));
      const changedAnswer = yield* answer(guest);
      expect(changedAnswer).toBe("changed");
      expect(second.container).not.toBe(first.container);

      // A new image loads a new copy, recreates the container that runs it, then removes the old copy. The
      // copy's new reference is unknown until it loads, so the container plans an update; its reconcile sees
      // another image and creates a new container.
      const newImage = yield* stack.plan(server(guest, { image: images.v2, message: "changed" }));
      expect(actions(newImage)).toEqual({
        engine: "noop",
        network: "noop",
        image: "replace",
        server: "update",
      });
      const third = yield* stack.deploy(server(guest, { image: images.v2, message: "changed" }));
      const fromNewImage = yield* answer(guest);
      expect(fromNewImage).toBe("changed");
      expect(third.image).not.toBe(second.image);
      expect(third.container).not.toBe(second.container);
      const replaced = yield* guestDocker(guest);
      expect(replaced.images).toBe(images.v2);

      yield* stack.destroy();
      const after = yield* guestDocker(guest);
      expect(after).toEqual(before);
      const config = yield* Deferred.await(dockerConfig);
      const contexts = yield* Process.run("docker", [
        "--config",
        config,
        "context",
        "ls",
        "--format",
        "{{.Name}}",
      ]);
      expect(Str.trim(contexts)).toBe("default");
    }),
  { timeout: 300_000 },
);

unsigned.test.provider(
  "without a certificate the Docker context cannot reach the guest",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      const error: unknown = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const engine = yield* Docker.Context("engine", {
              docker: `host=ssh://root@${guest.address}`,
            });
            return yield* Docker.Network("network", { context: engine });
          }),
        ),
      );
      // sshd refuses the CLI's login: the key has no certificate.
      expect(String(error)).toContain(
        `command [ssh -l root -o ConnectTimeout=30 -T -- ${guest.address} docker system dial-stdio] has exited with exit status 255`,
      );
      expect(String(error)).toContain("Permission denied (publickey)");
      const networks = yield* inGuest(
        guest,
        "docker network ls --filter type=custom --format '{{.Name}}'",
      );
      expect(networks).toBe("");
    }),
  { timeout: 120_000 },
);

selected.test.provider(
  "a loaded image comes from this computer's engine even when the environment selects another",
  (stack) =>
    Effect.gen(function* () {
      const { guest, images } = yield* fixture;
      const directory = yield* Deferred.await(dockerConfig);
      // In the fixture's Docker config, removed with it.
      yield* Process.run("docker", [
        "--config",
        directory,
        "context",
        "create",
        "selected",
        "--docker",
        `host=ssh://root@${guest.address}`,
      ]);
      yield* stack.destroy();
      const image = DockerSsh.LoadedImage("copy", { image: images.v1, context: "selected" });
      const loaded = yield* stack.deploy(image);
      expect(loaded.sourceId).toBe(images.v1);
      const there = yield* inGuest(guest, "docker images -a -q --no-trunc");
      expect(there).toBe(images.v1);
      const again = yield* stack.plan(image);
      expect(actions(again)).toEqual({ copy: "noop" });
      yield* stack.destroy();
      const left = yield* inGuest(guest, "docker images -a -q --no-trunc");
      expect(left).toBe("");
    }),
  { timeout: 120_000 },
);

elsewhere.test.provider(
  "a loaded image never comes from an engine the environment points the default context at",
  (stack) =>
    Effect.gen(function* () {
      const { guest, images } = yield* fixture;
      yield* stack.destroy();
      const error: unknown = yield* Effect.flip(
        stack.deploy(
          Effect.gen(function* () {
            const engine = yield* Docker.Context("engine", {
              docker: `host=ssh://root@${guest.address}`,
            });
            return yield* DockerSsh.LoadedImage("copy", { image: images.v1, context: engine });
          }),
        ),
      );
      expect(error).toBeInstanceOf(DockerSsh.SourceNotLocal);
      const there = yield* inGuest(guest, "docker images -a -q --no-trunc");
      expect(there).toBe("");
      yield* stack.destroy();
    }),
  { timeout: 120_000 },
);
