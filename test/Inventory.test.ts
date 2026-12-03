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
            url: "http://10.0.0.5:8080",
          },
          {
            name: "files",
            exposure: "lan",
            hostName: "files.lab.example.test",
            domain: "lab.example.test",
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
