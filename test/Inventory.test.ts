import { describe, expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import * as Inventory from "../src/Inventory.ts";

const lab = {
  domains: { public: "example.test", lan: "lab.example.test" },
  hosts: { web: { address: "10.0.0.5" }, nas: { address: "nas.lab.example.test" } },
  backends: { blog: { host: "web", port: 8080 }, files: { host: "nas", port: 80 } },
  routes: {
    blog: { backend: "blog", exposure: "public" },
    files: { backend: "files", exposure: "lan" },
  },
} as const;

/** A CA certificate (EC P-256, self-signed), only for the tests. */
const testCa = `${Arr.join(
  [
    "-----BEGIN CERTIFICATE-----",
    "MIIBWTCCAQCgAwIBAgIUfJYVwyu95WKayri+l7vd20j7lkQwCgYIKoZIzj0EAwIw",
    "EjEQMA4GA1UEAwwHdGVzdCBDQTAgFw0yNjEyMTMxNTAxNDZaGA8yMTI2MTExOTE1",
    "MDE0NlowEjEQMA4GA1UEAwwHdGVzdCBDQTBZMBMGByqGSM49AgEGCCqGSM49AwEH",
    "A0IABJcLwDXiBeByL0ujv/DEv9X+B0KBRb3RDIPj7GAW38ZjlTCq1qTGFZO+ajzM",
    "8qWz4feRO6WYpu0tyOrcx5n6z2CjMjAwMB0GA1UdDgQWBBQg0oJmM3993oJZRaWC",
    "yMz/kE/eGzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0cAMEQCIHkqLVwM",
    "aqrLBtVpFuLCFSLmopj+SB0hiP8vYjEOocX4AiART/lP6yuybIXql+zwnpIU+Bvs",
    "bcL6J1YR/0mqbl+0FQ==",
    "-----END CERTIFICATE-----",
  ],
  "\n",
)}\n`;
/** A private key's PEM block (its content made up). */
const key = "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n";

/** Not a certificate: a PEM block with nothing that parses. */
const brokenPem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

const bad = (backend: string) => `backend "${backend}" has no PEM certificates alone in tls.ca`;

/** The routes of a lab whose one backend is a container on the proxy's machine. */
const inContainer = (container: string) =>
  Inventory.routes(
    Inventory.make({
      ...lab,
      hosts: { zoltan: { address: "10.0.0.5" } },
      backends: { vault: { host: "zoltan", container, port: 8200 } },
      routes: { bao: { backend: "vault", exposure: "lan" } },
    }),
  );

describe("Inventory", () => {
  test("a backend or route naming something the inventory lacks does not compile", () => {
    Inventory.make({
      ...lab,
      // @ts-expect-error -- "mail" is not a host
      backends: { ...lab.backends, mail: { host: "mail", port: 25 } },
    });
    Inventory.make({
      ...lab,
      // @ts-expect-error -- "wiki" is not a backend
      routes: { ...lab.routes, wiki: { backend: "wiki", exposure: "lan" } },
    });
    // Components take only an inventory `make` checked: not a plain object, nor a copy of a checked one.
    const checked = Inventory.make(lab);
    /* oxlint-disable no-unsafe-class-instance-assignment, no-misused-spread, no-unsafe-return -- what these lines show */
    // @ts-expect-error -- not made by `make`
    const plain: Inventory.Checked = lab;
    // @ts-expect-error -- a copy, whose routes `make` never saw
    const copy: Inventory.Checked = { ...checked, inventory: { ...lab, routes: {} } };
    const broken = { ...lab, routes: { wiki: { backend: "wiki", exposure: "lan" } } } as const;
    // @ts-expect-error -- its constructor is private: only `make` checks
    expect(() => new Inventory.Checked(broken)).not.toThrow();
    // @ts-expect-error -- nor can a subclass reach it
    class Unchecked extends Inventory.Checked {}
    /* oxlint-enable no-unsafe-class-instance-assignment, no-misused-spread, no-unsafe-return */
    expect([plain, copy, Unchecked]).toHaveLength(3);
    // The same inventory, with every name present, compiles.
    expect(checked.inventory.routes.blog.backend).toBe("blog");
  });

  test("routes resolve to their host names and backends' addresses, sorted by name", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const routes = yield* Inventory.routes(Inventory.make(lab));
        expect(routes).toEqual([
          {
            name: "blog",
            exposure: "public",
            hostName: "blog.example.test",
            domain: "example.test",
            backend: "blog",
            url: "http://10.0.0.5:8080",
          },
          {
            name: "files",
            exposure: "lan",
            hostName: "files.lab.example.test",
            domain: "lab.example.test",
            backend: "files",
            url: "http://nas.lab.example.test:80",
          },
        ]);
      }),
    ));

  test("well-typed values that can't work fail with every problem", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        // A valid public domain of 250 characters: no route under it fits in 253.
        const long = `${Arr.join(Arr.replicate(Str.repeat(61)("a"), 4), ".")}.test`;
        const broken = Inventory.make({
          domains: { public: long, lan: "lab..test" },
          hosts: { web: { address: "10.0.0.256" } },
          backends: { blog: { host: "web", port: 70_000 } },
          routes: {
            "Not A Label": { backend: "blog", exposure: "public" },
            files: { backend: "blog", exposure: "lan" },
            www: { backend: "blog", exposure: "public" },
          },
        });
        const error = yield* Inventory.routes(broken).pipe(Effect.flip);
        expect(error).toBeInstanceOf(Inventory.InvalidRoutes);
        expect(error.problems).toEqual([
          {
            route: "domains.public",
            problem: `"_acme-challenge.${long}", its certificate's challenge, is longer than a DNS name may be (253)`,
          },
          { route: "domains.lan", problem: `"lab..test" is not a DNS name` },
          {
            route: "Not A Label",
            problem: `"Not A Label" is not a DNS label (lowercase letters, digits, inner hyphens)`,
          },
          { route: "Not A Label", problem: `backend "blog" has no valid port (70000)` },
          { route: "Not A Label", problem: `host "web" has no valid address ("10.0.0.256")` },
          { route: "files", problem: `backend "blog" has no valid port (70000)` },
          { route: "files", problem: `host "web" has no valid address ("10.0.0.256")` },
          { route: "www", problem: `"www.${long}" is longer than a DNS name may be (253)` },
          { route: "www", problem: `backend "blog" has no valid port (70000)` },
          { route: "www", problem: `host "web" has no valid address ("10.0.0.256")` },
        ]);
      }),
    ));

  test("an HTTPS backend's CA is rendered anew, one block per certificate, as Traefik reads it whole", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        // Traefik reads PEM as Go does: a space before a block or two blocks run together are not read.
        const ca = ` ${Str.trimEnd(testCa)}${testCa}`;
        const routes = yield* Inventory.routes(
          Inventory.make({
            ...lab,
            hosts: { mantis: { address: "10.0.0.7" } },
            backends: { apps: { host: "mantis", port: 443, tls: { serverName: "mantis", ca } } },
            routes: { shop: { backend: "apps", exposure: "public" } },
          }),
        );
        expect(Arr.map(routes, (route) => route.tls?.ca)).toEqual([`${testCa}${testCa}`]);
      }),
    ));

  test("a backend in a container on the proxy's machine is reached by its name", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const routes = yield* inContainer("openbao");
        expect(Arr.map(routes, (route) => route.url)).toEqual(["http://openbao:8200"]);
        const error = yield* inContainer("not/a/name").pipe(Effect.flip);
        expect(error.message).toContain('backend "vault" has no valid container name');
      }),
    ));

  test("a backend over HTTPS resolves to https with its name and CA; a bad name or CA fails", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const tls = { serverName: "mantis.lab.example.test", ca: testCa };
        const routes = yield* Inventory.routes(
          Inventory.make({
            ...lab,
            hosts: { mantis: { address: "10.0.0.7" } },
            backends: { apps: { host: "mantis", port: 443, tls } },
            routes: { shop: { backend: "apps", exposure: "public" } },
          }),
        );
        expect(routes).toEqual([
          {
            name: "shop",
            exposure: "public",
            hostName: "shop.example.test",
            domain: "example.test",
            backend: "apps",
            url: "https://10.0.0.7:443",
            tls,
          },
        ]);
        const error = yield* Inventory.routes(
          Inventory.make({
            ...lab,
            hosts: { mantis: { address: "10.0.0.7" } },
            backends: {
              apps: { host: "mantis", port: 443, tls: { serverName: "Mantis!", ca: "" } },
              broken: { host: "mantis", port: 443, tls: { serverName: "mantis", ca: brokenPem } },
              // A key beside the CA would land in the settings, readable to anyone on the host.
              keyed: {
                host: "mantis",
                port: 443,
                tls: {
                  serverName: "mantis",
                  ca: `${testCa}${key}`,
                },
              },
              trailing: {
                host: "mantis",
                port: 443,
                tls: { serverName: "mantis", ca: `${testCa}x` },
              },
              // A key behind a BEGIN line with more on it: Bun's parser skips both, to the certificate after them.
              hidden: {
                host: "mantis",
                port: 443,
                tls: { serverName: "mantis", ca: `-----BEGIN CERTIFICATE-----x\n${key}${testCa}` },
              },
              // In Traefik's settings `@` names a provider: `apps@file` is another service.
              "apps@file": { host: "mantis", port: 443, tls: { serverName: "mantis", ca: testCa } },
            },
            routes: {
              shop: { backend: "apps", exposure: "public" },
              broken: { backend: "broken", exposure: "public" },
              keyed: { backend: "keyed", exposure: "public" },
              trailing: { backend: "trailing", exposure: "public" },
              hidden: { backend: "hidden", exposure: "public" },
              file: { backend: "apps@file", exposure: "public" },
            },
          }),
        ).pipe(Effect.flip);
        expect(error.problems).toEqual([
          { route: "broken", problem: bad("broken") },
          {
            route: "file",
            problem: `backend "apps@file" is not a DNS label (lowercase letters, digits, inner hyphens)`,
          },
          { route: "hidden", problem: bad("hidden") },
          { route: "keyed", problem: bad("keyed") },
          { route: "shop", problem: `backend "apps" has no valid tls.serverName ("Mantis!")` },
          { route: "shop", problem: bad("apps") },
          { route: "trailing", problem: bad("trailing") },
        ]);
      }),
    ));

  test("both domains are checked, also with no route", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const empty = Inventory.make({
          domains: { public: "example.test", lan: "Not A Domain" },
          hosts: {},
          backends: {},
          routes: {},
        });
        const error = yield* Inventory.routes(empty).pipe(Effect.flip);
        expect(error.problems).toEqual([
          { route: "domains.lan", problem: `"Not A Domain" is not a DNS name` },
        ]);
      }),
    ));
});
