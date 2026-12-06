import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Provider from "alchemy/Provider";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Str from "effect/String";
import * as Owner from "../../lib/Owner.ts";
import * as Process from "../../lib/Process.ts";
import { quote, SshClient } from "../../lib/Ssh/SshClient.ts";
import { LoadedImage, LoadedImageProvider } from "./LoadedImage.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("DockerSsh") {}

/**
 * Puts an `ssh` first on `PATH` that runs the real one with the `SshClient`'s config: the Docker CLI runs `ssh` from
 * `PATH` and takes no SSH options, so this is its only way onto the client's certificate and connections.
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

/** Alchemy's Docker providers, reaching `host=ssh://root@<guest>` contexts through the stack's `SshClient`. */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([LoadedImage])).pipe(
    Layer.provide(LoadedImageProvider),
    Layer.provideMerge(Layer.effect(DockerEnvironment, environment)),
    Layer.provideMerge(Docker.providers()),
  );
