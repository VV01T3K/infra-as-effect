import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Provider from "alchemy/Provider";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Str from "effect/String";
import * as Owner from "../Owner.ts";
import * as Process from "../Process.ts";
import { quote, SshClient } from "../Ssh/SshClient.ts";
import { LoadedImage, LoadedImageProvider } from "./LoadedImage.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("DockerSsh") {}

/**
 * The environment that sends the Docker CLI's SSH connections through the `SshClient`: a directory first on
 * `PATH` whose `ssh` runs the real one with the client's config. A context `host=ssh://root@<guest>` then logs
 * in with the client's certificate, trusts only its known_hosts, and goes over its connection to the guest. The
 * CLI has no other way in: it runs `ssh` from `PATH`, and ssh reads no config named by the environment.
 */
const environment = Effect.gen(function* () {
  const ssh = yield* SshClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ambient = yield* DockerEnvironment;
  const searchPath = yield* Config.String("PATH");
  const found = yield* Process.run("sh", ["-c", "command -v ssh"]);
  const real = Str.trim(found);
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: yield* Owner.prefix("iae-docker-ssh"),
  });
  const wrapper = path.join(directory, "ssh");
  yield* fs.writeFileString(
    wrapper,
    `#!/bin/sh\nexec ${quote(real)} -F ${quote(ssh.config)} "$@"\n`,
  );
  yield* fs.chmod(wrapper, 0o755);
  return { ...ambient, PATH: `${directory}:${ambient["PATH"] ?? searchPath}` };
});

/**
 * Alchemy's Docker providers, reaching `ssh://` contexts through the stack's `SshClient` (its certificate,
 * known_hosts and connections), and `LoadedImage`. Docker resources whose `context` is a `Docker.Context` with
 * `docker: "host=ssh://root@<guest>"` deploy into that guest's dockerd; the others into this computer's.
 */
export const providers = Layer.effect(Providers, Provider.collection([LoadedImage])).pipe(
  Layer.provide(LoadedImageProvider),
  Layer.provideMerge(Layer.effect(DockerEnvironment, environment)),
  Layer.provideMerge(Docker.providers()),
);
