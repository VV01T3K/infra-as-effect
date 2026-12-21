// How bind mounts and devices are planned and checked, without a node: the cases a node can't easily be put in.
import { describe, expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import {
  type Change,
  changes,
  createConfig,
  type LxcProps,
  type Observed,
  rootOnly,
  validate,
} from "../../../src/providers/Proxmox/Config.ts";

const props = (overrides: Partial<LxcProps> = {}): LxcProps => ({
  node: "pve",
  vmid: 900,
  hostname: "guest",
  template: "local:vztmpl/alpine.tar.zst",
  memory: 256,
  disk: 1,
  network: { bridge: "vmbr0", address: "10.0.2.90/24", gateway: "10.0.2.2" },
  ...overrides,
});

/** A guest made from `base`, with `extra` keys on top. */
const observedOf = (base: LxcProps, extra: Record<string, string>): Observed => ({
  ...createConfig(base),
  rootfs: "local-lvm:vm-900-disk-0,size=1G",
  net0: "name=eth0,bridge=vmbr0,ip=10.0.2.90/24,gw=10.0.2.2,hwaddr=BC:24:11:00:00:01",
  ...extra,
});

/** The changes of the keys `pattern` matches, by key. */
const ofKeys = (found: ReadonlyArray<Change>, pattern: RegExp) =>
  Arr.sort(
    Arr.filter(found, (change) => pattern.test(change.key)),
    Order.mapInput(Order.String, (change: Change) => change.key),
  );

describe("devices", () => {
  const a = "/dev/net/tun";
  const b = "/dev/fuse";

  test("a device running at a key whose pending value is another keeps its key, whatever the order", () => {
    // A runs at dev0; B is pending at dev0 in its place.
    const running = observedOf(props(), { dev0: a });
    const observed = observedOf(props(), { dev0: b });
    for (const devices of [
      [{ path: b }, { path: a }],
      [{ path: a }, { path: b }],
    ]) {
      const found = ofKeys(changes({ props: props({ devices }), observed, running }), /^dev/);
      // A goes back to dev0 at the restart; B is passed in at once at a free key. Never A twice.
      expect(found).toEqual([
        { key: "dev0", kind: "restart", from: b, to: a },
        { key: "dev1", kind: "live", from: undefined, to: b },
      ]);
    }
  });

  test("a pending device moved to a free key keeps its options", () => {
    // A runs at dev0; B, write-protected, is pending there in its place.
    const running = observedOf(props(), { dev0: a });
    const observed = observedOf(props(), { dev0: `${b},deny-write=1` });
    const found = changes({
      props: props({ devices: [{ path: a }, { path: b }] }),
      observed,
      running,
    });
    expect(ofKeys(found, /^dev/)).toEqual([
      { key: "dev0", kind: "restart", from: `${b},deny-write=1`, to: a },
      { key: "dev1", kind: "live", from: undefined, to: `${b},deny-write=1` },
    ]);
  });

  test("a device's own options stay: only its path is the props'", () => {
    const observed = observedOf(props(), { dev0: `${a},deny-write=1,mode=0600` });
    const found = changes({ props: props({ devices: [{ path: a }] }), observed });
    expect(ofKeys(found, /^dev/)).toEqual([]);
  });
});

describe("bind mounts", () => {
  const data = { source: "/srv/data", path: "/mnt/data" };

  test("changing only read-only keeps the bind's other options", () => {
    const observed = observedOf(props(), {
      mp0: "/srv/data,mp=/mnt/data,mountoptions=noexec,backup=0",
    });
    const found = changes({
      props: props({ bindMounts: [{ ...data, readOnly: true }] }),
      observed,
    });
    expect(ofKeys(found, /^mp/)).toEqual([
      {
        key: "mp0",
        kind: "restart",
        from: "/srv/data,mp=/mnt/data,mountoptions=noexec,backup=0",
        to: "/srv/data,mp=/mnt/data,mountoptions=noexec,backup=0,ro=1",
      },
    ]);
  });

  test("a bind Proxmox VE shows with a named volume keeps its other options", () => {
    const observed = observedOf(props(), {
      mp0: "volume=/srv/data,mp=/mnt/data,mountoptions=noexec",
    });
    const found = changes({
      props: props({ bindMounts: [{ ...data, readOnly: true }] }),
      observed,
    });
    expect(ofKeys(found, /^mp/)).toEqual([
      {
        key: "mp0",
        kind: "restart",
        from: "volume=/srv/data,mp=/mnt/data,mountoptions=noexec",
        to: "/srv/data,mp=/mnt/data,mountoptions=noexec,ro=1",
      },
    ]);
    expect(rootOnly({ key: "mp0", value: "volume=/srv/data,mp=/mnt/data" })).toBe(true);
  });

  test("a pending bind moved to a free key keeps its options", () => {
    const other = { source: "/srv/other", path: "/mnt/other" };
    const running = observedOf(props(), { mp0: "/srv/data,mp=/mnt/data" });
    const observed = observedOf(props(), { mp0: "/srv/other,mp=/mnt/other,mountoptions=noexec" });
    const found = changes({ props: props({ bindMounts: [data, other] }), observed, running });
    expect(ofKeys(found, /^mp/)).toEqual([
      {
        key: "mp0",
        kind: "restart",
        from: "/srv/other,mp=/mnt/other,mountoptions=noexec",
        to: "/srv/data,mp=/mnt/data",
      },
      {
        key: "mp1",
        kind: "live",
        from: undefined,
        to: "/srv/other,mp=/mnt/other,mountoptions=noexec",
      },
    ]);
  });

  test("a running bind keeps its key from a volume pending there", () => {
    // mp0 runs the bind; a volume for /mnt/vol is pending in its place.
    const running = observedOf(props(), { mp0: "/srv/data,mp=/mnt/data" });
    const observed = observedOf(props(), {
      mp0: "local-lvm:vm-900-disk-1,mp=/mnt/vol,backup=0,size=1G",
    });
    const found = changes({
      props: props({
        bindMounts: [data],
        mountPoints: [{ storage: "local-lvm", size: 1, path: "/mnt/vol" }],
      }),
      observed,
      running,
    });
    // The bind goes back to mp0 at the restart; the volume is made at a free key. Never the bind twice.
    expect(Arr.map(ofKeys(found, /^mp/), (change) => [change.key, change.kind, change.to])).toEqual(
      [
        ["mp0", "restart", "/srv/data,mp=/mnt/data"],
        ["mp1", "live", "local-lvm:1,mp=/mnt/vol,backup=0"],
      ],
    );
  });

  test("a volume pending at a running bind's key and path takes none of its options into the bind", () => {
    const running = observedOf(props(), { mp0: "/srv/data,mp=/mnt/data,mountoptions=noexec" });
    const observed = observedOf(props(), {
      mp0: "local-lvm:vm-900-disk-1,mp=/mnt/data,backup=1,size=1G",
    });
    const found = changes({ props: props({ bindMounts: [data] }), observed, running });
    expect(ofKeys(found, /^mp/)).toEqual([
      {
        key: "mp0",
        kind: "restart",
        from: "local-lvm:vm-900-disk-1,mp=/mnt/data,backup=1,size=1G",
        to: "/srv/data,mp=/mnt/data,mountoptions=noexec",
      },
    ]);
  });

  test("a new bind at the path of a volume pending elsewhere takes none of its options", () => {
    const running = observedOf(props(), { mp0: "/srv/other,mp=/mnt/other" });
    const observed = observedOf(props(), {
      mp0: "local-lvm:vm-900-disk-1,mp=/mnt/data,backup=1,size=1G",
    });
    const found = changes({
      props: props({ bindMounts: [data, { source: "/srv/other", path: "/mnt/other" }] }),
      observed,
      running,
    });
    expect(Arr.filter(ofKeys(found, /^mp/), (change) => change.kind === "live")).toEqual([
      { key: "mp1", kind: "live", from: undefined, to: "/srv/data,mp=/mnt/data" },
    ]);
  });

  test("a bind running at a key whose pending value is another keeps its key, whatever the order", () => {
    const other = { source: "/srv/other", path: "/mnt/other" };
    const running = observedOf(props(), { mp0: "/srv/data,mp=/mnt/data" });
    const observed = observedOf(props(), { mp0: "/srv/other,mp=/mnt/other" });
    for (const bindMounts of [
      [other, data],
      [data, other],
    ]) {
      const found = ofKeys(changes({ props: props({ bindMounts }), observed, running }), /^mp/);
      expect(found).toEqual([
        {
          key: "mp0",
          kind: "restart",
          from: "/srv/other,mp=/mnt/other",
          to: "/srv/data,mp=/mnt/data",
        },
        { key: "mp1", kind: "live", from: undefined, to: "/srv/other,mp=/mnt/other" },
      ]);
    }
  });
});

/** The prop `validate` refuses `overrides` for. */
const refused = (overrides: Partial<LxcProps>) =>
  Effect.runSync(
    validate(props(overrides)).pipe(
      Effect.flip,
      Effect.map((error) => error.prop),
    ),
  );

describe("validate", () => {
  test("paths with empty, . or .. parts are refused, for every kind of mount and for devices", () => {
    expect(refused({ devices: [{ path: "/dev/../etc/shadow" }] })).toBe("devices");
    expect(refused({ devices: [{ path: "/dev/net/./tun" }] })).toBe("devices");
    expect(refused({ bindMounts: [{ source: "/srv//data", path: "/mnt/data" }] })).toBe(
      "bindMounts",
    );
    expect(refused({ bindMounts: [{ source: "/srv/data", path: "/mnt/data/" }] })).toBe(
      "bindMounts",
    );
    expect(
      refused({ mountPoints: [{ storage: "local-lvm", size: 1, path: "/mnt/../data" }] }),
    ).toBe("mountPoints");
  });

  test("mount points that nest are refused, whatever kind each is", () => {
    expect(
      refused({
        mountPoints: [{ storage: "local-lvm", size: 1, path: "/srv" }],
        bindMounts: [{ source: "/tank/media", path: "/srv/media" }],
      }),
    ).toBe("mountPoints, bindMounts, devices");
    expect(
      refused({
        bindMounts: [
          { source: "/tank/media", path: "/srv/media" },
          { source: "/tank/files", path: "/srv" },
        ],
      }),
    ).toBe("mountPoints, bindMounts, devices");
    // A shared prefix is no nesting.
    const kept = Effect.runSync(
      validate(
        props({
          bindMounts: [
            { source: "/tank/a", path: "/srv/a" },
            { source: "/tank/ab", path: "/srv/ab" },
          ],
        }),
      ),
    );
    expect(kept.bindMounts).toHaveLength(2);
  });

  test("a bind source below /dev/ is refused: Proxmox VE takes it for a device", () => {
    expect(refused({ bindMounts: [{ source: "/dev/shm", path: "/mnt/shm" }] })).toBe("bindMounts");
    expect(refused({ bindMounts: [{ source: "/dev", path: "/mnt/dev" }] })).toBe("bindMounts");
  });

  test("a device below a mount point, or at its path, is refused", () => {
    expect(
      refused({
        bindMounts: [{ source: "/srv/dri", path: "/dev/dri" }],
        devices: [{ path: "/dev/dri/renderD128" }],
      }),
    ).toBe("mountPoints, bindMounts, devices");
    expect(
      refused({
        bindMounts: [{ source: "/srv/tun", path: "/dev/net/tun" }],
        devices: [{ path: "/dev/net/tun" }],
      }),
    ).toBe("mountPoints, bindMounts, devices");
  });

  test("a storage that is no storage ID is refused: a path would mount the machine's directory", () => {
    expect(refused({ mountPoints: [{ storage: "/srv", size: 1, path: "/mnt/data" }] })).toBe(
      "mountPoints",
    );
    expect(refused({ storage: "/srv" })).toBe("storage");
  });

  test("two names of one destination are refused", () => {
    expect(
      refused({
        mountPoints: [{ storage: "local-lvm", size: 1, path: "/mnt/data" }],
        bindMounts: [{ source: "/srv/data", path: "/mnt//data" }],
      }),
    ).toBe("bindMounts");
  });
});

describe("DNS servers", () => {
  const observed = observedOf(props({ nameservers: ["10.0.2.3"] }), {});
  const kinds = (overrides: Partial<LxcProps>) =>
    Arr.map(ofKeys(changes({ props: props(overrides), observed }), /^nameserver$/), (change) => [
      change.kind,
      change.to,
    ]);

  test("another server waits for a restart, unless the guest takes it live; dropping them always waits", () => {
    expect(kinds({ nameservers: ["1.1.1.1"] })).toEqual([["restart", "1.1.1.1"]]);
    expect(kinds({ nameservers: ["1.1.1.1"], liveDns: true })).toEqual([["live", "1.1.1.1"]]);
    expect(kinds({ liveDns: true })).toEqual([["restart", undefined]]);
  });
});
