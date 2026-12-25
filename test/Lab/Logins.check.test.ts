// How the live stacks log in, on Proxmox VE in QEMU (test/fixtures/ProxmoxVe.ts): each deploy, a process of its own, with
// the CA in the directory the bootstrap run names; and that run's token for the machine's API, gone with it.
import { expect } from "bun:test";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Lab from "../../src/Lab/index.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as Test from "../fixtures/Harness.ts";
import * as Check from "../fixtures/ProxmoxVe.ts";

const { test } = Test.make({ providers: Layer.empty });

const Tokens = Schema.Struct({ tokenid: Schema.String, expire: Schema.Int }).pipe(
  Schema.Array,
  Schema.fromJsonString,
);

test(
  "stacks given the bootstrap run's CA directory log in with its certificates, and its API token ends with it",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stage = yield* Check.stage("logins");
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-logins-test-" });
    const ca = yield* CertificateAuthority.openLocal(directory);
    yield* stage.trust(ca);
    const context = yield* Layer.build(
      Lab.logins({
        machines: { [stage.node]: { address: stage.address, hostKey: stage.hostKey } },
        guests: ["10.0.2.30"],
      }),
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ SSH_CA_DIRECTORY: directory }),
      ),
    );
    const ssh = Context.get(context, SshClient);
    const hostname = yield* ssh.run(stage.node, "hostname");
    expect(Str.trim(hostname)).toBe(stage.node);

    const http = yield* HttpClient.HttpClient;
    const answer = (token: Lab.MachineToken) =>
      http
        .get(`${stage.url}/api2/json/nodes`, {
          headers: {
            authorization: `PVEAPIToken=${Redacted.value(token.id)}=${Redacted.value(token.secret)}`,
          },
        })
        .pipe(
          Effect.map((response) => response.status),
          Effect.provideService(FetchHttpClient.RequestInit, Check.requestInit(stage)),
        );
    const token = yield* Effect.gen(function* () {
      const before = yield* Clock.currentTimeMillis;
      const made = yield* Lab.machineToken(stage.node);
      const after = yield* Clock.currentTimeMillis;
      // A killed run deletes nothing: Proxmox VE ends the token itself, three hours after it was made.
      const tokens = yield* ssh
        .run(stage.node, "pveum user token list root@pam --output-format json")
        .pipe(Effect.flatMap(Schema.decodeEffect(Tokens)));
      const expiry = Arr.map(
        Arr.filter(tokens, ({ tokenid }) => `root@pam!${tokenid}` === Redacted.value(made.id)),
        ({ expire }) => expire * 1000 - 3 * 60 * 60 * 1000,
      );
      expect(expiry).toHaveLength(1);
      expect(expiry[0]).toBeGreaterThanOrEqual(before);
      expect(expiry[0]).toBeLessThan(after + 1000);
      const status = yield* answer(made);
      expect(status).toBe(200);
      return made;
    }).pipe(Effect.scoped, Effect.provideService(SshClient, ssh));
    const status = yield* answer(token);
    expect(status).toBe(401);
  }).pipe(Effect.scoped),
);
