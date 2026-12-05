// A Forgejo Actions runner, registered through Forgejo's API. Which jobs may get deploy credentials is OpenBao's
// call (`CiLogin`, docs/decisions.md); the token reaches the container as an environment variable.
import * as Docker from "@alchemy.run/docker";
import type { Input } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import type { Connection } from "../Forgejo/Client.ts";
import * as Forgejo from "../Forgejo/index.ts";
import * as Host from "../Host/index.ts";
import { directory, type PinnedImage, pinnedImage, type Target } from "./Target.ts";

/** infra-as-script's services/forgejo-runner/versions.yml (`forgejo_runner_version`), as Forgejo's image. */
export const runnerImage: PinnedImage = {
  name: "data.forgejo.org/forgejo/runner",
  tag: "13.2.2@sha256:a8543a45fe62bebef0534d5c223cf485d3294e6dd2e42a82dbcbfd40c54a6a22",
};

/** Its configuration, start script and Forgejo's CA on the target, mounted read only. */
const configPath = "/etc/forgejo-runner";
/** The tmpfs its configuration, with the token, is written to at start. */
const runtimePath = "/run/forgejo-runner";
/** Stands for the token in the configuration on the target; the start script puts the token in its place. */
const tokenPlaceholder = "@RUNNER_TOKEN@";

export interface ForgejoRunnerProps {
  readonly target: Target;
  /** The Forgejo it takes jobs from: what `Forgejo(...)` returns. */
  readonly forgejo: {
    readonly connection: Input<Connection>;
    /** Forgejo's address, as the runner and its jobs reach it. */
    readonly url: string;
    /** The CA that signed Forgejo's certificate (PEM). */
    readonly ca: string;
  };
  /**
   * Whose jobs it takes: every repository's (the checks), or one repository's (the deploys), named by a
   * `Forgejo.Repository`'s outputs so the runner waits for it.
   */
  readonly scope:
    | { readonly kind: "instance" }
    | {
        readonly kind: "repository";
        readonly owner: Input<string>;
        readonly repository: Input<string>;
      };
  /** Its name in Forgejo. */
  readonly name: string;
  /**
   * The labels it declares, each with the image its jobs run in: a job runs here when its `runs-on` names one. The
   * images are loaded into the target like every other, so a job never pulls one.
   */
  readonly labels: Readonly<Record<string, PinnedImage>>;
  /**
   * Jobs at once. The deploy runner takes one, so deploys never overlap.
   * @default 1
   */
  readonly capacity?: number;
  /**
   * Its directory on the target.
   * @default "/opt/forgejo-runner"
   */
  readonly directory?: string;
}

/** A label can't be one: Forgejo matches `runs-on` against it. */
export class InvalidRunnerLabels extends Schema.TaggedError<
  InvalidRunnerLabels,
  { readonly brand: unique symbol }
>()("InvalidRunnerLabels", {
  labels: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `runner labels must be non-empty words of letters, digits, _ . - (got ${Arr.join(this.labels, ", ")})`;
  }
}

/** Renders a plain value as JSON (which YAML reads too), with a newline at the end. */
const json = (value: unknown) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(value).pipe(
    Effect.map((text) => `${text}\n`),
    Effect.orDie,
  );

/** The runner's configuration, the token left out (`tokenPlaceholder`). */
const renderConfig = (options: {
  readonly url: string;
  readonly uuid: string;
  readonly capacity: number;
  readonly labels: ReadonlyArray<readonly [string, string]>;
}) =>
  json({
    log: { level: "info" },
    runner: { capacity: options.capacity, timeout: "1h" },
    server: {
      connections: {
        forgejo: {
          url: options.url,
          uuid: options.uuid,
          token: tokenPlaceholder,
          labels: Arr.map(options.labels, ([label, ref]) => `${label}:docker://${ref}`),
        },
      },
    },
    // Off: a cache shared between repositories would let one repository's pull request hand tools to another's jobs.
    cache: { enabled: false },
    container: {
      // A network of its own for each job.
      network: "",
      privileged: false,
      valid_volumes: [],
      // Jobs get no access to Docker itself.
      docker_host: "-",
      // Its images are loaded, never pulled: the target may have no registry to pull from.
      force_pull: false,
      // Jobs look up no name under the computer's search domain (the lab's): infra-as-script's AGENTS.md.
      options: "--dns-search=.",
    },
  });

const startScript = `#!/bin/sh
# Managed by infra-as-effect (src/Components/ForgejoRunner.ts): the runner's start, its token from the environment.
set -eu
umask 077
sed "s|${tokenPlaceholder}|$RUNNER_TOKEN|" ${configPath}/config.json > ${runtimePath}/config.json
unset RUNNER_TOKEN
exec forgejo-runner daemon --config ${runtimePath}/config.json
`;

const validLabel = /^[A-Za-z0-9_.-]+$/;

/**
 * A runner on `target`: registered with Forgejo for `scope`, connecting to Forgejo directly with Forgejo's CA, and
 * running jobs in containers of the target's Docker (it holds the target's Docker socket; its jobs do not). Returns
 * the container and the registration.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const ForgejoRunner = (id: string, props: ForgejoRunnerProps) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target, forgejo } = props;
      const path = props.directory ?? "/opt/forgejo-runner";
      const labels = Record.toEntries(props.labels);
      if (
        !Arr.isReadonlyArrayNonEmpty(labels) ||
        !Arr.every(labels, ([label]) => validLabel.test(label))
      ) {
        return yield* InvalidRunnerLabels.make({ labels: Arr.map(labels, ([label]) => label) });
      }

      const registration = yield* Forgejo.Runner("registration", {
        forgejo: forgejo.connection,
        scope: props.scope,
        name: props.name,
      });

      // Each label with its image's reference in the target, once loaded.
      const empty: Output.Output<ReadonlyArray<readonly [string, string]>> = Output.literal([]);
      const jobImages = yield* Effect.reduce(
        labels,
        () => empty,
        (loadedSoFar, [label, jobImage]) =>
          pinnedImage(`job-image-${label}`, jobImage, target).pipe(
            Effect.map((loaded) =>
              Output.all(loadedSoFar, loaded.imageRef).pipe(
                Output.map(([soFar, ref]) => [...soFar, [label, ref] as const]),
              ),
            ),
          ),
      );

      const dir = yield* directory("directory", target, path, ["trust"]);
      const config = yield* Host.File("config", {
        host: dir.host,
        path: `${path}/config.json`,
        content: Output.all(registration.uuid, jobImages).pipe(
          Output.mapEffect(([uuid, refs]) =>
            renderConfig({ url: forgejo.url, uuid, capacity: props.capacity ?? 1, labels: refs }),
          ),
        ),
      });
      const start = yield* Host.File("start", {
        host: dir.host,
        path: `${path}/start.sh`,
        content: startScript,
        mode: "0755",
      });
      const ca = yield* Host.File("forgejo-ca", {
        host: dir.host,
        path: `${path}/trust/forgejo-ca.pem`,
        content: forgejo.ca,
      });

      const loaded = yield* pinnedImage("image", runnerImage, target);
      // Its way to Forgejo and out.
      const network = yield* Docker.Network("network", { context: target.context });

      const container = yield* Docker.Container("container", {
        context: target.context,
        image: loaded,
        // Root in its container for the target's Docker socket: the jobs' containers are made there.
        user: "0:0",
        entrypoint: "/usr/bin/dumb-init",
        command: ["--", `${configPath}/start.sh`],
        environment: {
          RUNNER_TOKEN: registration.token,
          // The system's CAs, and Forgejo's.
          SSL_CERT_DIR: `/etc/ssl/certs:${configPath}/trust`,
        },
        networks: [{ name: network.name }],
        volumes: [
          { hostPath: path, containerPath: configPath, readOnly: true },
          { hostPath: "/var/run/docker.sock", containerPath: "/var/run/docker.sock" },
        ],
        tmpfs: [
          { path: runtimePath, size: "1m", mode: 0o700 },
          // The image's working directory, which it declares a volume: the runner keeps nothing there (its
          // registration is in its configuration), and an anonymous volume would outlive the container.
          { path: "/data", size: "16m", mode: 0o700 },
        ],
        labels: {
          // Each is read at start only: a new one replaces the container.
          "infra-as-effect.config-sha256": config.sha256,
          "infra-as-effect.start-sha256": start.sha256,
          "infra-as-effect.forgejo-ca-sha256": ca.sha256,
        },
        restart: "unless-stopped",
        noNewPrivileges: true,
        dnsSearch: ["."],
        start: true,
      });

      return { container, registration };
    }),
  );
