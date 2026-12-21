import { describe, expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import type { LabGuest } from "../../src/Lab/Guests.ts";
import * as Live from "../../src/Lab/Live.ts";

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
});
