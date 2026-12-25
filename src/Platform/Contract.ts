// What a public app's `alchemy.run.ts` imports to deploy onto the lab without knowing it (docs/plan.md, "Public
// apps"). Nothing here names a host, domain, user or path of the lab: those are the Platform stack's outputs, in the
// state store the deploy environment points at. At a local stage (`isLocal`), an app runs on this computer's Docker.
// It imports no lab code (test/Platform/Contract.test.ts checks that), so a public repository can use it as is.
import * as Docker from "@alchemy.run/docker";
import { postgresState } from "@alchemy.run/sql/PostgresState";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { RemovalPolicy } from "alchemy/RemovalPolicy";
import { Stage } from "alchemy/Stage";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";

/** Where an app's secrets are: a kv-v2 engine of OpenBao, read at deploy time with the deploy's own token. */
export const SecretsLocation = Schema.Struct({
  /** OpenBao's address, `https://<host>:8200`. */
  address: Schema.String,
  /** The engine's data path the apps' secrets are below, e.g. `kv/data/apps`: an app's are at `<path>/<name>`. */
  path: Schema.String,
});
export type SecretsLocation = typeof SecretsLocation.Type;

/** Per stage, everything an app needs to deploy onto the lab. */
export const Outputs = Schema.Struct({
  /** The Docker endpoint the app's resources go to, as a Docker context takes it (`host=ssh://<user>@<host>`). */
  // Never blank: Docker would fall back to the deploying computer's own endpoint.
  docker: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty()),
  /** The Docker network the lab's proxy finds apps on. */
  network: Schema.String,
  /** The base domain: an app is reached at `<name>.<domain>`. */
  domain: Schema.String,
  /** How visitors reach that name: `https` behind the lab's proxy. */
  scheme: Schema.Literals(["http", "https"]),
  /** The proxy's settings for every app's router, as Traefik's Docker labels take them (`{ entrypoints: "web" }`). */
  router: Schema.Record(Schema.String, Schema.String),
  secrets: SecretsLocation,
});
export type Outputs = typeof Outputs.Type;

/**
 * The Platform stack's handle: the private repository deploys it per stage with `Platform.make`; an app at any stage
 * but a local one references it with `yield* Platform`, which fails the plan when the stage has no Platform.
 */
export class Platform extends Alchemy.Stack<Platform, Outputs>()("Platform") {}

/** An app's secret could not be read. */
export class SecretUnreadable extends Schema.TaggedError<
  SecretUnreadable,
  { readonly brand: unique symbol }
>()("SecretUnreadable", { message: Schema.String, cause: Schema.optional(Schema.Defect()) }) {}

/**
 * The state store the deploy environment names: the PostgreSQL database of `STATE_DATABASE_URL`, its secrets sealed with
 * `ALCHEMY_STATE_PASSPHRASE`; else `.alchemy` on this computer, sealed too if there is a passphrase. `yield* Platform`
 * reads the Platform's outputs from this same store.
 */
export const state = Layer.unwrap(
  Effect.gen(function* () {
    const url = yield* Config.option(Config.Redacted("STATE_DATABASE_URL"));
    const passphrase = yield* Config.option(Config.Redacted("ALCHEMY_STATE_PASSPHRASE"));
    if (Option.isSome(url)) {
      // Every write first asks whether the stage's lock still holds. By default a yes stands for 5 seconds, in which a
      // deploy that lost its lock to a restart of the database would write beside the next one.
      return postgresState({ url: url.value, leaseCheckTtlMs: 0 }).pipe(
        Layer.provide(passphraseEncryption()),
      );
    }
    return Option.isSome(passphrase)
      ? Alchemy.localState().pipe(Layer.provide(passphraseEncryption()))
      : Alchemy.localState();
  }),
).pipe(Layer.orDie);

/**
 * Whether `stage` runs on this computer's Docker without a Platform: `local`, `dev`, and `alchemy dev`'s default
 * `dev_<user>`. Every other stage needs the Platform there.
 */
export const isLocal = (stage: string) =>
  stage === "local" ||
  stage === "dev" ||
  (Str.startsWith("dev_")(stage) && stage.length > "dev_".length);

const decodeOutputs = Schema.decodeUnknownEffect(Outputs);

const KvSecret = Schema.Struct({
  data: Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) }),
});

/** `keys` of the app's secret `<path>/<name>`, read with `BAO_TOKEN`. */
const readSecrets = Effect.fnUntraced(function* (
  location: SecretsLocation,
  name: string,
  keys: ReadonlyArray<string>,
) {
  const token = yield* Config.Redacted("BAO_TOKEN");
  const http = yield* HttpClient.HttpClient;
  const url = `${Str.replace(/\/+$/, "")(location.address)}/v1/${location.path}/${name}`;
  const failed = (message: string) => (cause: unknown) =>
    SecretUnreadable.make({ message: `secret ${location.path}/${name}: ${message}`, cause });
  const response = yield* http
    .execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("X-Vault-Token", Redacted.value(token)),
        HttpClientRequest.acceptJson,
      ),
    )
    .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.mapError(failed("no answer")));
  const secret = yield* HttpClientResponse.schemaBodyJson(KvSecret)(response).pipe(
    Effect.mapError(failed("not a kv-v2 secret")),
  );
  const values = secret.data.data;
  const missing = Arr.filter(keys, (key) => !Record.has(values, key));
  if (Arr.isArrayNonEmpty(missing)) {
    return yield* SecretUnreadable.make({
      message: `secret ${location.path}/${name} has no ${Arr.join(missing, ", ")}`,
    });
  }
  return Record.fromEntries(Arr.map(keys, (key) => [key, Redacted.make(values[key] ?? "")]));
});

/** `keys` from environment variables of the same names: an app's secrets on this computer. */
const localSecrets = (keys: ReadonlyArray<string>) =>
  Effect.forEach(
    keys,
    (key) => Config.Redacted(key).pipe(Effect.map((value) => [key, value] as const)),
    { concurrency: 1 },
  ).pipe(Effect.map(Record.fromEntries));

/** The Docker label every container of an app carries, with its `name`: how the lab finds it (its backup, for one). */
export const nameLabel = "platform.name";

export interface ServiceProps {
  /** A DNS label, unique on the Platform: the name other containers of the app reach it by. */
  readonly name: string;
  /** The image to run: a reference the Docker endpoint can pull, or one it has. */
  readonly image: string;
  /** The image's command, if not its own. */
  readonly command?: ReadonlyArray<string>;
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * Keys of the app's secret, passed as environment variables of the same names: read from OpenBao on the
   * Platform, from this computer's environment without it.
   */
  readonly secrets?: ReadonlyArray<string>;
  /**
   * Named volumes, by name, and where each is mounted. Kept when the app goes, unless the policy is `destroy`. The
   * lab backs them up only if its inventory says how (src/Backups/Restic.ts, `AppJob`).
   */
  readonly volumes?: Readonly<Record<string, string>>;
}

export interface AppProps extends ServiceProps {
  /** The app's name at the Platform's domain, and its router's. */
  readonly name: string;
  /** The port the app answers HTTP on. */
  readonly port: number;
}

/** Labels that give the app a router in the lab's proxy, on `platform`'s network. */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- a plain function of three values, no data-first form.
export const routeLabels = (platform: Outputs, name: string, port: number) => {
  const router = `traefik.http.routers.${name}`;
  return {
    "traefik.enable": "true",
    "traefik.docker.network": platform.network,
    [`${router}.rule`]: `Host(\`${name}.${platform.domain}\`)`,
    ...Record.mapKeys(platform.router, (key) => `${router}.${key}`),
    [`traefik.http.services.${name}.loadbalancer.server.port`]: String(port),
  };
};

/**
 * A container of the app, with an HTTP route on `port` or none. `url` is the route's address, for {@link app}, which
 * always has one.
 */
const deploy = (id: string, props: ServiceProps, port: number | undefined) =>
  Effect.gen(function* () {
    const stage = yield* Stage;
    const keys = props.secrets ?? [];
    // The volumes' policy: the one the declaration runs under, `retain` when there is none.
    const policy = yield* Effect.serviceOption(RemovalPolicy).pipe(
      Effect.map(Option.getOrElse((): RemovalPolicy["Service"] => "retain")),
    );
    const declareVolumes = (context: Docker.Context | "default") =>
      Effect.forEach(
        Record.toEntries(props.volumes ?? {}),
        ([name, path]) =>
          Docker.Volume(`${id}-${name}`, { context }).pipe(
            Effect.provideService(RemovalPolicy, policy),
            Effect.map((volume) => ({ hostPath: volume.name, containerPath: path })),
          ),
        { concurrency: 1 },
      );
    const common = {
      image: props.image,
      ...(props.command === undefined ? {} : { command: [...props.command] }),
      restart: "unless-stopped" as const,
      // Signals reach the app, which runs as PID 1 otherwise and may ignore them.
      init: true,
      // Names resolve as given: never under the deploying computer's search domain.
      dnsSearch: ["."],
      start: true,
    };
    if (isLocal(stage)) {
      const secrets = yield* localSecrets(keys);
      const volumes = yield* declareVolumes("default");
      const container = yield* Docker.Container(id, {
        ...common,
        context: "default",
        environment: { ...props.environment, ...secrets },
        volumes,
        ...(port === undefined ? {} : { ports: [{ external: "127.0.0.1:0", internal: port }] }),
      });
      const url = () =>
        container.ports.pipe(
          Output.map((ports) => `http://127.0.0.1:${String(ports[`${String(port)}/tcp`])}`),
        );
      return { container, volumes, url };
    }
    // Checked against this copy of the contract: a stored record without a field must not reach Docker as `undefined`,
    // which would send the app to the deploying computer's own endpoint.
    const platform = (yield* Platform).pipe(
      Output.mapEffect((stored: unknown) => decodeOutputs(stored).pipe(Effect.orDie)),
    );
    const context = yield* Docker.Context(`${id}-engine`, {
      docker: platform.pipe(Output.map((outputs: Outputs) => outputs.docker)),
    });
    const volumes = yield* declareVolumes(context);
    // Read in the plan, from the Platform's location; a secret that can't be read fails the plan with its message.
    const secrets = Arr.isReadonlyArrayNonEmpty(keys)
      ? platform.pipe(
          Output.mapEffect((outputs: Outputs) =>
            readSecrets(outputs.secrets, props.name, keys).pipe(Effect.orDie),
          ),
        )
      : Output.asOutput({});
    const container = yield* Docker.Container(id, {
      ...common,
      context,
      environment: secrets.pipe(Output.map((values) => ({ ...props.environment, ...values }))),
      volumes,
      // On the apps' network by its name, which the app's other containers use.
      networks: [
        {
          name: platform.pipe(Output.map((outputs: Outputs) => outputs.network)),
          aliases: [props.name],
        },
      ],
      labels: platform.pipe(
        Output.map((outputs: Outputs) => ({
          ...(port === undefined ? {} : routeLabels(outputs, props.name, port)),
          [nameLabel]: props.name,
        })),
      ),
    });
    const url = () =>
      platform.pipe(
        Output.map((outputs: Outputs) => `${outputs.scheme}://${props.name}.${outputs.domain}`),
      );
    return { container, volumes, url };
  });

/**
 * An app with an HTTP route and its volumes. At a local stage ({@link isLocal}): on this computer's Docker, published
 * on a free port of 127.0.0.1, its secrets from environment variables, and `url` is that address. At any other stage:
 * on the Platform's Docker endpoint, joined to its network with route labels, its secrets from OpenBao, and `url` is
 * its name at the Platform's domain.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const app = (id: string, props: AppProps) =>
  deploy(id, props, props.port).pipe(
    Effect.map(({ container, volumes, url }) => ({ container, volumes, url: url() })),
  );

/**
 * A container of an app without a route, such as its database: like {@link app}, but nothing reaches it from
 * outside. On the Platform the app's other containers reach it on the apps' network by its `name`; at a local stage
 * it is on this computer's Docker, unpublished.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const service = (id: string, props: ServiceProps) =>
  deploy(id, props, undefined).pipe(
    Effect.map(({ container, volumes }) => ({ container, volumes })),
  );
