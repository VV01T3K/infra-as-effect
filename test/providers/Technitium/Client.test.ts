// Which node the client believes: the administrator's password goes to nobody else. A web service on 127.0.0.1 that
// takes any login stands in for the node.
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { session } from "../../../src/providers/Technitium/Client.ts";
import * as Technitium from "../../../src/providers/Technitium/index.ts";
import * as Test from "../../fixtures/Harness.ts";
import * as Tls from "../../fixtures/Tls.ts";

const { test } = Test.make({ providers: Layer.empty });

/** Its URL, at an address `certificate` may name or not. */
const serve = (certificate: Tls.Certificate) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert: certificate.certificate, key: Redacted.value(certificate.key) },
        fetch: () => Response.json({ status: "ok", token: "a-session" }),
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  ).pipe(Effect.map((server) => `https://127.0.0.1:${server.port}`));

test(
  "a node is logged in to only with a certificate for its address from the given CA",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const other = path.join(directory, "other");
    yield* fs.makeDirectory(other);
    const ca = yield* Tls.makeCa(directory);
    yield* Tls.makeCa(other);
    const logIn = (certificate: Tls.Certificate) =>
      serve(certificate).pipe(
        Effect.flatMap(session),
        Effect.scoped,
        Effect.provideService(
          Technitium.Credentials,
          Effect.succeed({ username: "admin", password: Redacted.make("test"), ca }),
        ),
      );

    const right = { name: "ns1", addresses: ["127.0.0.1"] };
    const taken = yield* Tls.certificate({ directory, ...right }).pipe(Effect.flatMap(logIn));
    expect(taken.url).toStartWith("https://127.0.0.1:");

    const refusal = (certificate: Tls.Certificate) => logIn(certificate).pipe(Effect.flip);
    const otherNode = yield* Tls.certificate({ directory, name: "ns2", addresses: ["192.0.2.2"] });
    const misnamed = yield* refusal(otherNode);
    expect(Schema.is(Technitium.NodeUnreachable)(misnamed)).toBe(true);
    expect(misnamed.reason).toContain("ERR_TLS_CERT_ALTNAME_INVALID");
    const foreign = yield* Tls.certificate({ directory: other, ...right });
    const unsigned = yield* refusal(foreign);
    expect(Schema.is(Technitium.NodeUnreachable)(unsigned)).toBe(true);
    expect(unsigned.reason).toContain("certificate signature failure");
  }),
);
