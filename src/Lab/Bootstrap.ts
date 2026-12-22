import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Str from "effect/String";
import * as Owner from "../lib/Owner.ts";
import { CertificateAuthority } from "../lib/Ssh/CertificateAuthority.ts";
import { quote, SshClient, type SshConnectionError } from "../lib/Ssh/SshClient.ts";
import { OpenBaoClient } from "../providers/OpenBao/Client.ts";
import { type Connection, Credentials } from "../providers/OpenBao/Credentials.ts";
import * as Secrets from "../Secrets/index.ts";
import { connect, type Reach, signers } from "./Logins.ts";
import { trustScript } from "./MachineTrust.ts";

/** What a deploy within the run works with. */
export interface Logins {
  /** The CA it signs with, and a client certified by it. */
  readonly ca: CertificateAuthority["Service"];
  readonly ssh: SshClient["Service"];
  /** The same for a stack deployed by another process (`logins`): its environment. */
  readonly environment: Readonly<Record<string, string>>;
}

export interface BootstrapProps<E, R> {
  readonly reach: Reach;
  /** OpenBao's container, once `core` is deployed. */
  readonly openbao: { readonly host: string; readonly name: string };
  /**
   * Has root on the machines run the script in this file, so they trust the run's CA. Called once, when one of them
   * refuses the run's certificate; the run then waits, up to half an hour, until every one takes it.
   */
  readonly trust: (
    script: string,
    ca: CertificateAuthority["Service"],
  ) => Effect.Effect<void, E, R>;
  /** Deploys the guests; again at the end, signed by OpenBao's CA. */
  readonly guests: (logins: Logins) => Effect.Effect<void, E, R>;
  /** Deploys restic and OpenBao (`Core`). */
  readonly core: (logins: Logins) => Effect.Effect<void, E, R>;
  /** Opens OpenBao with its data back (`Secrets.openFromBackup`); returns its root token. */
  readonly open: (logins: Logins) => Effect.Effect<Redacted.Redacted, E, R>;
  /** Deploys `Access`. */
  readonly access: (logins: Logins, openbao: Connection) => Effect.Effect<void, E, R>;
}

/** A refusal of the run's certificate: the machine doesn't trust the run's CA yet. */
const refused = (error: SshConnectionError) => Str.includes("Permission denied")(error.message);

/** A free port of this computer's loopback address. */
const freePort = Effect.sync(() => {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
  const { port } = server;
  server.stop(true);
  return port;
});

/** OpenBao's API from this computer, for the enclosing scope: through its machine's SSH, as it is plain HTTP. */
const tunnel = Effect.fn("Bootstrap.tunnel")(function* (server: {
  readonly host: string;
  readonly name: string;
}) {
  const ssh = yield* SshClient;
  const http = yield* HttpClient.HttpClient;
  const address = yield* ssh.run(
    server.host,
    `docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' ${quote(server.name)} | cut -d' ' -f1`,
  );
  const port = yield* freePort;
  // A connection of its own: a forward over the shared one would outlive this scope.
  yield* ChildProcess.make(
    "ssh",
    [
      "-F",
      ssh.config,
      "-o",
      "ControlPath=none",
      "-o",
      "ExitOnForwardFailure=yes",
      "-N",
      "-L",
      `127.0.0.1:${port}:${Str.trim(address)}:8200`,
      server.host,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
  );
  const url = `http://127.0.0.1:${port}`;
  yield* http
    .get(`${url}/v1/sys/health`)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 60 }),
    );
  return url;
});

/**
 * Builds the lab up to where everyday deploys take over, in the recovery order (docs/plan.md): the guests, restic and
 * OpenBao alone, OpenBao's data from its backup, then OpenBao's SSH CAs. Until those exist the run signs its logins and
 * the guests' keys with a CA of its own, deleted with it (docs/decisions.md, "Access and secrets"); at the end machines
 * and guests trust only OpenBao's. A run that stopped is run again: the machines are asked to trust the new run's CA,
 * and what is done stays.
 *
 * Returns what later deploys use: OpenBao's connection and logins certified by its CA, for the enclosing scope.
 */
export const bootstrap = Effect.fn("Lab.bootstrap")(function* <E, R>(props: BootstrapProps<E, R>) {
  const { reach, openbao } = props;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: yield* Owner.prefix("iae-bootstrap"),
  });
  const caDirectory = path.join(directory, "ca");
  yield* fs.makeDirectory(caDirectory);
  const ca = yield* CertificateAuthority.openLocal(caDirectory);
  const ssh = yield* connect(reach, ca);
  const machines = Record.keys(reach.machines);
  const login = Effect.forEach(machines, (machine) => ssh.exec(machine, "true"), {
    concurrency: 1,
    discard: true,
  });

  yield* login.pipe(
    Effect.catchIf(refused, () =>
      Effect.gen(function* () {
        const script = path.join(directory, "trust.sh");
        yield* fs.writeFileString(script, trustScript(ca.userCaPublicKey));
        yield* props.trust(script, ca);
        yield* login.pipe(
          // Seldom enough that sshd's penalty for a refused login (5 s each, enforced from 15 s) never adds up: it
          // would hold for the owner's own login from this computer too.
          Effect.retry({ while: refused, schedule: Schedule.spaced("10 seconds"), times: 180 }),
        );
      }),
    ),
  );

  const own: Logins = { ca, ssh, environment: { SSH_CA_DIRECTORY: caDirectory } };
  yield* props.guests(own);
  yield* props.core(own);
  const root = yield* props.open(own);
  const address = yield* tunnel(openbao).pipe(Effect.provideService(SshClient, ssh));
  const http = yield* HttpClient.HttpClient;
  /** Calls OpenBao with `token`. */
  const withToken = (token: Redacted.Redacted) => {
    const client = OpenBaoClient.make.pipe(
      Effect.provideService(Credentials, Effect.succeed({ address, token })),
      Effect.provideService(HttpClient.HttpClient, http),
    );
    return Effect.provideServiceEffect(OpenBaoClient, client);
  };
  const token = yield* Secrets.deployToken("3h").pipe(withToken(root));
  const connection: Connection = { address, token };
  const environment = { BAO_ADDR: address, BAO_TOKEN: Redacted.value(token) };
  yield* props.access({ ...own, environment: { ...own.environment, ...environment } }, connection);

  // The machines trust OpenBao's CA alone now; the guests still trust the run's, and are signed again through them.
  const signed = yield* CertificateAuthority.makeOpenBao(signers).pipe(withToken(token));
  const certified = yield* connect(reach, signed);
  const lasting: Logins = { ca: signed, ssh: certified, environment };
  yield* props.guests(lasting);
  yield* Effect.logInfo(
    `the lab's base is up: ${Arr.join(machines, ", ")} and their guests take only OpenBao's certificates`,
  );
  return { ...lasting, openbao: connection, rootToken: root };
});
