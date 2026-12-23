import { describe, expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Str from "effect/String";
import { labRecords } from "../../src/Dns/index.ts";
import type { LabGuest } from "../../src/Lab/Guests.ts";
import * as Live from "../../src/Lab/Live.ts";
import { checkAll, LabDrifted } from "../../stacks/drift.ts";
import { order } from "../../stacks/run.ts";

const all: ReadonlyArray<LabGuest> = [
  ...Record.values(Live.guests.torus),
  ...Record.values(Live.guests.kestrel),
];

/** The first three numbers of an IPv4 address: its /24. */
const network24 = (address: string) => Arr.join(Arr.take(Str.split(address, "."), 3), ".");

describe("the live lab", () => {
  test("no two guests share a vmid, an address or a MAC", () => {
    for (const key of ["vmid", "address", "mac"] as const) {
      const values = Arr.map(all, (guest) => guest[key]);
      expect(Arr.dedupe(values)).toHaveLength(values.length);
    }
  });

  test("each guest is in its network, the infra one unless it names another", () => {
    for (const guest of all) {
      expect(guest.network ?? Live.networks.infra).toMatchObject({ prefix: 24 });
      expect(network24(guest.address)).toBe(
        network24((guest.network ?? Live.networks.infra).gateway),
      );
    }
  });

  test("every name works, each route at zoltan's proxy", () => {
    // Any CA does: only the names count here.
    const inventory = Live.inventory(Live.machines.torus.apiCa);
    const records = Effect.runSync(labRecords(inventory, "zoltan"));
    const at = (address: string) =>
      Arr.map(
        Arr.filter(records, (record) => record.value === address),
        (record) => `${record.name}.${record.zone}`,
      );
    expect(at(Live.guests.kestrel.zoltan.address)).toEqual([
      "bao.lab.wsiwiec.com",
      "git.lab.wsiwiec.com",
      "pdm.lab.wsiwiec.com",
      "unifi.lab.wsiwiec.com",
      "zoltan.lab.wsiwiec.com",
      "cruise.wsiwiec.com",
    ]);
    expect(at(Live.guests.torus.nas.address)).toEqual(["nas.lab.wsiwiec.com"]);
  });

  test("the names in the inventory are the ones the services' certificates are for", () => {
    const { routes, domains } = Live.inventory("").inventory;
    const names = Arr.map(Record.keys(routes), (name) => `${name}.${domains.lan}`);
    expect(names).toContain(Live.serviceNames.forgejo);
    expect(names).toContain(Live.serviceNames.pdm);
  });

  test("an everyday deploy has every stack but the router", () => {
    // What the stacks share, and the commands.
    const others = ["bootstrap", "deploy", "drift", "guests", "live", "run"];
    const files = Arr.map(
      Arr.fromIterable(new Bun.Glob("*.ts").scanSync(`${import.meta.dir}/../../stacks`)),
      Str.replace(".ts", ""),
    );
    const stacks = Arr.filter(files, (file) => !Arr.contains([...others, "router"], file));
    expect(Arr.sort(stacks, Order.String)).toEqual(Arr.sort(order, Order.String));
  });

  test("the nightly check goes on after a stack that differs, and names each", () => {
    const checked = Ref.makeUnsafe(Arr.empty<string>());
    const exitCodes: Readonly<Record<string, number>> = { torus: 1, pdm: 1 };
    const error = checkAll((stack) =>
      checked.pipe(Ref.update(Arr.append(stack)), Effect.as(exitCodes[stack] ?? 0)),
    ).pipe(Effect.flip, Effect.runSync);
    expect(checked.pipe(Ref.get, Effect.runSync)).toEqual([...order]);
    expect(error).toBeInstanceOf(LabDrifted);
    expect(error).toMatchObject({ stacks: ["torus", "pdm"] });
  });
});
