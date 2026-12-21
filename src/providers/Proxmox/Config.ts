// Props as Proxmox VE configuration keys, and how each change reaches a running container (PVE::LXC::Config's
// hotplug, checked on the check stage). Pure: the local node uses it to behave as Proxmox VE does.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import { InvalidLxcProps } from "./Errors.ts";

/** A volume of its own, mounted into the guest. */
export interface MountPoint {
  /**
   * Absolute path in the guest; it identifies the mount point. A new path is a new volume: the volume at the old
   * path is detached at the next restart, and Proxmox VE keeps it as an unused disk.
   */
  path: string;
  /** Storage that holds the volume, e.g. `local-lvm`. */
  storage: string;
  /** Size in GiB. It can grow on a running guest; it never shrinks. */
  size: number;
  /**
   * Whether vzdump backs the volume up with the guest.
   * @default false
   */
  backup?: boolean;
}

/**
 * A directory of the guest's machine, mounted into the guest. Only root@pam may set one: the live node applies it
 * with `pct set` over the machine's root SSH. A new one reaches a running guest at once; a change or removal waits
 * for the next restart.
 */
export interface BindMount {
  /** Absolute path of the directory on the machine, e.g. `/tank/files`. */
  source: string;
  /** Absolute path in the guest; it identifies the mount, as a mount point's path does. */
  path: string;
  /**
   * Whether the guest may only read it.
   * @default false
   */
  readOnly?: boolean;
}

/**
 * A device of the guest's machine, passed into the guest (e.g. `/dev/net/tun`). Only root@pam may set one, as for
 * bind mounts. A new one reaches a running guest at once; a removal waits for the next restart.
 */
export interface Device {
  /** Its path on the machine and in the guest, below `/dev/`. */
  path: string;
}

export interface Network {
  /** The node's bridge, e.g. `vmbr0`. */
  bridge: string;
  /** IPv4 address with prefix length (`10.20.0.10/24`), or `dhcp`. */
  address: string;
  gateway?: string;
  /** VLAN tag on the bridge. */
  vlan?: number;
  /** MAC address. Without one Proxmox VE picks one when it creates the guest, and keeps it. */
  mac?: string;
}

export interface LxcProps {
  /** The Proxmox VE node the guest runs on. Changing it replaces the guest. */
  node: string;
  /** The guest's ID on its cluster: its identity. Changing it replaces the guest. */
  vmid: number;
  hostname: string;
  /**
   * Volume ID of the template, e.g. `local:vztmpl/alpine-3.24-default_20261105_amd64.tar.xz`. It only seeds a new
   * guest: changing it never touches an existing one.
   */
  template: string;
  /**
   * Storage of the root disk. Changing it replaces the guest.
   * @default "local-lvm"
   */
  storage?: string;
  /** @default 1 */
  cores?: number;
  /** Memory in MiB. */
  memory: number;
  /**
   * Swap in MiB.
   * @default 0
   */
  swap?: number;
  /** Root disk size in GiB. It can grow on a running guest; making it smaller replaces the guest. */
  disk: number;
  network: Network;
  /** DNS servers; without them the guest uses its node's. */
  nameservers?: ReadonlyArray<string>;
  /**
   * Whether a change of `nameservers` reaches the running guest at once, without a restart: `Guests.lxc` then
   * declares a `Proxmox.LxcDns`, which writes them into the guest. Otherwise the guest restarts for it.
   * @default false
   */
  liveDns?: boolean;
  /**
   * Changing it replaces the guest.
   * @default true
   */
  unprivileged?: boolean;
  /** Only nesting: Proxmox VE lets only root@pam set the others. */
  features?: { nesting?: boolean };
  mountPoints?: ReadonlyArray<MountPoint>;
  bindMounts?: ReadonlyArray<BindMount>;
  devices?: ReadonlyArray<Device>;
  /**
   * What the Proxmox VE web console opens: a login prompt (`tty`), a root shell (`shell`) or /dev/console.
   * @default "tty"
   */
  console?: "tty" | "shell" | "console";
  /**
   * Whether the guest starts with its node.
   * @default true
   */
  onboot?: boolean;
  /**
   * Whether the guest runs. A deploy starts or stops it to match.
   * @default true
   */
  started?: boolean;
  /**
   * Allow a change that needs a new guest. The old guest and its disks go with the replacement, unless the removal
   * policy retains them; then the deploy fails, since the vmid is still taken.
   * @default false
   */
  allowReplacement?: boolean;
}

/** A configuration as Proxmox VE returns it: key to value, numbers as numbers or strings. */
export type Observed = Readonly<Record<string, unknown>>;

/**
 * How a change reaches a running guest: `live` at once, `restart` as a pending change the next restart applies,
 * `resize` through the resize call (at once), `replace` only by a new guest.
 */
export type ChangeKind = "live" | "restart" | "resize" | "replace";

export interface Change {
  readonly key: string;
  readonly kind: ChangeKind;
  /** What the configuration says now, if anything. */
  readonly from: string | undefined;
  /**
   * What to write: the value to set, or `undefined` to delete the key. For `resize`, the size, e.g. `4G`; for
   * `replace`, what would differ.
   */
  readonly to: string | undefined;
}

/** `key: from -> to`, for messages and logs. */
export const describe = (change: Change): string =>
  `${change.key}: ${change.from ?? "(none)"} -> ${change.to ?? "(none)"}`;

const text = (value: unknown): string | undefined =>
  value === undefined || value === null
    ? undefined
    : typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? `${value}`
        : undefined;

const flag = (value: boolean) => (value ? "1" : "0");

/** Whether a mount point's volume is a directory of the machine: a bind mount's. */
const isBindVolume = (volume: string | undefined) =>
  volume !== undefined && Str.startsWith("/")(volume);

/**
 * `a=1,b=2` as `{ a: "1", b: "2" }`; the volume, a leading item without `=` or a `volume=` item (Proxmox VE takes
 * both), is returned as `volume` and not among the options.
 */
const parseOptions = (value: string) => {
  const items = Str.split(value, ",");
  const head = Arr.head(items).pipe(Option.getOrElse(() => ""));
  const positional = Str.includes("=")(head) ? undefined : head;
  const { volume: named, ...options } = Record.fromEntries(
    Arr.filterMap(positional === undefined ? items : Arr.drop(items, 1), (item) => {
      const match = /^([^=]*)=(.*)$/.exec(item);
      return match === null
        ? Result.failVoid
        : Result.succeed([match[1] ?? "", match[2] ?? ""] as const);
    }),
  );
  return { volume: positional ?? named, options };
};

const formatOptions = (entries: ReadonlyArray<readonly [string, string | undefined]>) =>
  Arr.join(
    Arr.filterMap(entries, ([key, value]) =>
      value === undefined ? Result.failVoid : Result.succeed(`${key}=${value}`),
    ),
    ",",
  );

/** A size as Proxmox VE writes it (`512M`, `8G`, `1T`), in GiB. */
const gibibytes = (size: string | undefined): number | undefined => {
  if (size === undefined) return undefined;
  const match = /^(\d+(?:\.\d+)?)([KMGT]?)$/.exec(size);
  if (match === null) return undefined;
  const [, amount = "0", unit = ""] = match;
  const scale: Record<string, number> = {
    K: 1 / 1024 ** 2,
    M: 1 / 1024,
    G: 1,
    T: 1024,
    "": 1 / 1024 ** 3,
  };
  return Number(amount) * (scale[unit] ?? 1);
};

const networkOptions = (network: Network, hwaddr: string | undefined) =>
  formatOptions([
    ["name", "eth0"],
    ["bridge", network.bridge],
    ["ip", network.address],
    ["gw", network.gateway],
    ["tag", network.vlan === undefined ? undefined : `${network.vlan}`],
    ["hwaddr", network.mac ?? hwaddr],
  ]);

const bindOptions = (bind: BindMount): string =>
  `${bind.source},${formatOptions([
    ["mp", bind.path],
    ["ro", bind.readOnly === true ? "1" : undefined],
  ])}`;

/** Whether `value` (a mount point key's) mounts `bind` as the props describe it; other options may differ. */
const sameBind = (value: string, bind: BindMount) => {
  const parsed = parseOptions(value);
  return (
    parsed.volume === bind.source &&
    parsed.options["mp"] === bind.path &&
    (parsed.options["ro"] ?? "0") === flag(bind.readOnly ?? false)
  );
};

/** `bind` with the other options of an entry that mounts at its path (`mountoptions`, ...), which stay. */
const withBind = (options: Readonly<Record<string, string>>, bind: BindMount): string =>
  `${bind.source},${formatOptions(
    Record.toEntries({ ...options, mp: bind.path, ro: bind.readOnly === true ? "1" : undefined }),
  )}`;

/** A path `pct set` takes as it is: absolute, without spaces, commas or quotes. */
const plainPath = /^\/[A-Za-z0-9._/-]+$/;

/** An absolute path below / that names its place one way only: no empty, `.` or `..` parts, no trailing slash. */
const canonicalPath = (path: string) =>
  Str.startsWith("/")(path) &&
  path !== "/" &&
  Arr.every(
    Arr.drop(Str.split(path, "/"), 1),
    (part) => part !== "" && part !== "." && part !== "..",
  );

const mountOptions = (volume: string, mount: MountPoint, size: string | undefined): string =>
  `${volume},${formatOptions([
    ["mp", mount.path],
    ["backup", flag(mount.backup ?? false)],
    ["size", size],
  ])}`;

const cidr = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/(\d{1,2}))?$/;
const isIpv4 = (value: string, prefix: boolean) => {
  const match = cidr.exec(value);
  if (match === null || (match[5] !== undefined) !== prefix) return false;
  const octets = Arr.map(match.slice(1, 5), Number);
  return Arr.every(octets, (octet) => octet <= 255) && Number(match[6] ?? 0) <= 32;
};

const positive = (value: number | undefined) =>
  value === undefined || (Number.isInteger(value) && value > 0);

/** The props, or the first prop the guest cannot have. */
export const validate = (props: LxcProps) =>
  Effect.gen(function* () {
    const invalid = (prop: string, reason: string) =>
      Effect.fail(InvalidLxcProps.make({ vmid: props.vmid, prop, reason }));
    if (!Number.isInteger(props.vmid) || props.vmid < 100 || props.vmid > 999_999_999) {
      return yield* invalid("vmid", "must be a whole number from 100 to 999999999");
    }
    if (!/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(props.hostname)) {
      return yield* invalid(
        "hostname",
        `${props.hostname} is not a host name (letters, digits, -)`,
      );
    }
    if (!positive(props.cores) || !positive(props.memory) || !positive(props.disk)) {
      return yield* invalid("cores, memory, disk", "must be whole numbers above 0");
    }
    if (props.swap !== undefined && (!Number.isInteger(props.swap) || props.swap < 0)) {
      return yield* invalid("swap", "must be a whole number, 0 or more");
    }
    const { network } = props;
    if (network.address !== "dhcp" && !isIpv4(network.address, true)) {
      return yield* invalid(
        "network.address",
        `${network.address} is not dhcp or an IPv4 address/prefix`,
      );
    }
    if (network.gateway !== undefined && !isIpv4(network.gateway, false)) {
      return yield* invalid("network.gateway", `${network.gateway} is not an IPv4 address`);
    }
    if (
      network.vlan !== undefined &&
      !(Number.isInteger(network.vlan) && network.vlan >= 1 && network.vlan <= 4094)
    ) {
      return yield* invalid("network.vlan", "must be a whole number from 1 to 4094");
    }
    if (network.mac !== undefined && !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(network.mac)) {
      return yield* invalid("network.mac", `${network.mac} is not a MAC address in upper case`);
    }
    for (const server of props.nameservers ?? []) {
      if (!isIpv4(server, false))
        return yield* invalid("nameservers", `${server} is not an IPv4 address`);
    }
    // Proxmox VE's storage IDs; anything else could name a directory of the machine, which it mounts as a bind.
    const storageId = /^[a-zA-Z][a-zA-Z0-9._-]*[a-zA-Z0-9]$/;
    if (props.storage !== undefined && !storageId.test(props.storage)) {
      return yield* invalid("storage", `${props.storage} is not a storage ID`);
    }
    const mounts = props.mountPoints ?? [];
    for (const mount of mounts) {
      if (!storageId.test(mount.storage)) {
        return yield* invalid("mountPoints", `${mount.path}: ${mount.storage} is not a storage ID`);
      }
      if (!canonicalPath(mount.path)) {
        return yield* invalid(
          "mountPoints",
          `${mount.path} is not an absolute path below / without empty, . or .. parts`,
        );
      }
      if (!positive(mount.size))
        return yield* invalid("mountPoints", `${mount.path}: size must be above 0`);
    }
    if (Arr.dedupe(Arr.map(mounts, (mount) => mount.path)).length !== mounts.length) {
      return yield* invalid("mountPoints", "two mount points have the same path");
    }
    const binds = props.bindMounts ?? [];
    for (const bind of binds) {
      // Proxmox VE takes a source below /dev/ for a device, not a directory to bind.
      if (bind.source === "/dev" || Str.startsWith("/dev/")(bind.source)) {
        return yield* invalid("bindMounts", `${bind.source} is a device path: pass it as a device`);
      }
      for (const path of [bind.source, bind.path]) {
        if (!plainPath.test(path) || !canonicalPath(path)) {
          return yield* invalid(
            "bindMounts",
            `${path} is not an absolute path below / of letters, digits, . _ - / without empty, . or .. parts`,
          );
        }
      }
    }
    const paths = [
      ...Arr.map(mounts, (mount) => mount.path),
      ...Arr.map(binds, (bind) => bind.path),
    ];
    if (Arr.dedupe(paths).length !== paths.length) {
      return yield* invalid("bindMounts", "a bind mount has the path of another mount");
    }
    const devices = props.devices ?? [];
    for (const device of devices) {
      if (
        !plainPath.test(device.path) ||
        !canonicalPath(device.path) ||
        !Str.startsWith("/dev/")(device.path)
      ) {
        return yield* invalid("devices", `${device.path} is not a path below /dev/`);
      }
    }
    if (Arr.dedupe(Arr.map(devices, (device) => device.path)).length !== devices.length) {
      return yield* invalid("devices", "two devices have the same path");
    }
    // Proxmox VE mounts in path order only at start, and passes devices in before mounts: one added to a running
    // guest above another hides it.
    const destinations = [...paths, ...Arr.map(devices, (device) => device.path)];
    for (const outer of destinations) {
      const inner = Arr.findFirst(destinations, (path) => Str.startsWith(`${outer}/`)(path));
      if (Option.isSome(inner)) {
        return yield* invalid(
          "mountPoints, bindMounts, devices",
          `${inner.value} is below ${outer}: mount points and devices may not nest`,
        );
      }
    }
    if (Arr.dedupe(destinations).length !== destinations.length) {
      return yield* invalid(
        "mountPoints, bindMounts, devices",
        "a device has the path of a mount point",
      );
    }
    return props;
  });

/** The configuration of a new guest, as the create call takes it. */
export const createConfig = (props: LxcProps): Record<string, string | number> => {
  const storage = props.storage ?? "local-lvm";
  const config: Record<string, string | number> = {
    hostname: props.hostname,
    cores: props.cores ?? 1,
    memory: props.memory,
    swap: props.swap ?? 0,
    rootfs: `${storage}:${props.disk}`,
    net0: networkOptions(props.network, undefined),
    unprivileged: flag(props.unprivileged ?? true),
    onboot: flag(props.onboot ?? true),
  };
  if (props.nameservers !== undefined && props.nameservers.length > 0) {
    config["nameserver"] = Arr.join(props.nameservers, " ");
  }
  if (props.features?.nesting === true) config["features"] = "nesting=1";
  if ((props.console ?? "tty") !== "tty") config["cmode"] = props.console ?? "tty";
  const mounts = props.mountPoints ?? [];
  Arr.forEach(mounts, (mount, index) => {
    config[`mp${index}`] = mountOptions(`${mount.storage}:${mount.size}`, mount, undefined);
  });
  Arr.forEach(props.bindMounts ?? [], (bind, index) => {
    config[`mp${mounts.length + index}`] = bindOptions(bind);
  });
  Arr.forEach(props.devices ?? [], (device, index) => {
    config[`dev${index}`] = device.path;
  });
  return config;
};

const mountKey = /^mp(\d+)$/;
const deviceKey = /^dev(\d+)$/;

/** Whether a key's value only root@pam may set: a bind mount (its volume is a path) or a device. */
export const rootOnly = ({
  key,
  value,
}: {
  readonly key: string;
  readonly value: string | undefined;
}): boolean =>
  deviceKey.test(key) ||
  (mountKey.test(key) && value !== undefined && isBindVolume(parseOptions(value).volume));

/**
 * Whether two values of a mount point key differ in nothing but the backup flag: a change Proxmox VE 9 applies to a
 * running guest at once.
 */
export const onlyBackupDiffers = ({
  from,
  to,
}: {
  readonly from: string;
  readonly to: string;
}): boolean => {
  const a = parseOptions(from);
  const b = parseOptions(to);
  const keys = Arr.dedupe([...Record.keys(a.options), ...Record.keys(b.options)]);
  return (
    a.volume === b.volume &&
    Arr.every(keys, (key) => key === "backup" || a.options[key] === b.options[key])
  );
};

/**
 * What differs between `props` and `observed`, and how each difference reaches a running guest. Keys the props do
 * not describe (description, tags, other features than nesting) are left alone. `running`, the configuration
 * without pending changes, finds a mount point whose volume a pending change moves or detaches.
 */
export const changes = ({
  props,
  observed,
  running,
}: {
  readonly props: LxcProps;
  readonly observed: Observed;
  readonly running?: Observed | undefined;
}): ReadonlyArray<Change> => {
  const found: Array<Change> = [];
  const compare = (
    key: string,
    kind: ChangeKind,
    want: string | undefined,
    have: string | undefined,
  ) => {
    if (want !== have) found.push({ key, kind, from: have, to: want });
  };
  const value = (key: string) => text(observed[key]);

  compare("hostname", "live", props.hostname, value("hostname"));
  compare("cores", "live", `${props.cores ?? 1}`, value("cores"));
  compare("memory", "live", `${props.memory}`, value("memory"));
  compare("swap", "live", `${props.swap ?? 0}`, value("swap"));
  compare("onboot", "live", flag(props.onboot ?? true), value("onboot") ?? "0");

  const net = value("net0");
  const hwaddr = net === undefined ? undefined : parseOptions(net).options["hwaddr"];
  const wantNet = networkOptions(props.network, hwaddr);
  if (
    net === undefined ||
    !sameOptions(parseOptions(wantNet).options, parseOptions(net).options, networkKeys)
  ) {
    found.push({ key: "net0", kind: "live", from: net, to: wantNet });
  }

  const nameserver =
    props.nameservers === undefined || props.nameservers.length === 0
      ? undefined
      : Arr.join(props.nameservers, " ");
  const haveNameserver = value("nameserver");
  if (Arr.join(Str.split(haveNameserver ?? "", /\s+/), " ") !== (nameserver ?? "")) {
    found.push({
      key: "nameserver",
      // Removing them leaves the node's servers to the next start: only a restart writes those.
      kind: props.liveDns === true && nameserver !== undefined ? "live" : "restart",
      from: haveNameserver,
      to: nameserver,
    });
  }

  const features = value("features");
  const featureOptions = features === undefined ? {} : parseOptions(features).options;
  const nesting = flag(props.features?.nesting ?? false);
  if ((featureOptions["nesting"] ?? "0") !== nesting) {
    const rest = Record.toEntries(Record.remove(featureOptions, "nesting"));
    const entries: Array<readonly [string, string]> =
      nesting === "1" ? [["nesting", "1"], ...rest] : rest;
    found.push({
      key: "features",
      kind: "restart",
      from: features,
      to: entries.length === 0 ? undefined : formatOptions(entries),
    });
  }

  const cmode = props.console ?? "tty";
  const haveCmode = value("cmode");
  if ((haveCmode ?? "tty") !== cmode) {
    found.push({
      key: "cmode",
      kind: "restart",
      from: haveCmode,
      to: cmode === "tty" ? undefined : cmode,
    });
  }

  compare(
    "unprivileged",
    "replace",
    flag(props.unprivileged ?? true),
    value("unprivileged") ?? "0",
  );

  const rootfs = value("rootfs");
  const storage = props.storage ?? "local-lvm";
  if (rootfs === undefined) {
    found.push({ key: "rootfs", kind: "replace", from: undefined, to: `${storage}:${props.disk}` });
  } else {
    const parsed = parseOptions(rootfs);
    const haveStorage = Str.split(parsed.volume ?? "", ":")[0];
    const haveSize = gibibytes(parsed.options["size"]) ?? 0;
    if (haveStorage !== storage) {
      found.push({ key: "rootfs", kind: "replace", from: rootfs, to: `${storage}:${props.disk}` });
    } else if (haveSize > props.disk) {
      found.push({ key: "rootfs", kind: "replace", from: rootfs, to: `size=${props.disk}G` });
    } else if (haveSize < props.disk) {
      found.push({ key: "rootfs", kind: "resize", from: rootfs, to: `${props.disk}G` });
    }
  }

  // A mount point is its path, not its index: matching by index would mount one volume where another was. The
  // running guest's volumes come first: a pending change may move one away from its path, or another onto it.
  const mountsOf = (config: Observed) =>
    Arr.filterMap(Record.toEntries(config), ([key, raw]) => {
      const have = text(raw);
      return mountKey.test(key) && have !== undefined
        ? Result.succeed({ key, have, parsed: parseOptions(have) })
        : Result.failVoid;
    });
  const observedMounts = mountsOf(observed);
  const runningMounts = running === undefined ? observedMounts : mountsOf(running);
  const mounts = props.mountPoints ?? [];
  const atPath = (list: typeof observedMounts, path: string, free: (key: string) => boolean) =>
    Arr.findFirst(list, (item) => item.parsed.options["mp"] === path && free(item.key));
  const fromRunning = Arr.map(mounts, (mount) => atPath(runningMounts, mount.path, () => true));
  /** Keys that keep the volume of a wanted path: never removed, never given to a new one. */
  const kept = new Set(
    Arr.flatMap(fromRunning, (match) =>
      match.pipe(
        Option.map((m) => m.key),
        Option.toArray,
      ),
    ),
  );
  // The running guest's bind mounts keep their keys too, before any pending volume is matched to one.
  const binds = props.bindMounts ?? [];
  const bindsRunning = Arr.map(binds, (bind) => {
    const match = atPath(runningMounts, bind.path, (key) => !kept.has(key));
    Option.map(match, (m) => kept.add(m.key));
    return match;
  });
  const taken = new Set([
    ...kept,
    ...Arr.map([...observedMounts, ...runningMounts], (mount) => mount.key),
  ]);
  let next = 0;
  /** The lowest mount point key no volume uses, for a new mount point. */
  const freeKey = () => {
    while (taken.has(`mp${next}`)) next++;
    const key = `mp${next}`;
    taken.add(key);
    return key;
  };
  Arr.forEach(mounts, (mount, index) => {
    const existing = Option.orElse(Arr.get(fromRunning, index).pipe(Option.flatten), () =>
      atPath(observedMounts, mount.path, (key) => !kept.has(key)),
    );
    if (Option.isNone(existing)) {
      found.push({
        key: freeKey(),
        kind: "live",
        from: undefined,
        to: mountOptions(`${mount.storage}:${mount.size}`, mount, undefined),
      });
      return;
    }
    const { key, have, parsed } = existing.value;
    kept.add(key);
    const pending = text(observed[key]);
    const volume = parsed.volume ?? "";
    const haveSize = gibibytes(parsed.options["size"]) ?? 0;
    if (Str.split(volume, ":")[0] !== mount.storage || haveSize > mount.size) {
      found.push({
        key,
        kind: "replace",
        from: pending,
        to: mountOptions(`${mount.storage}:${mount.size}`, mount, undefined),
      });
      return;
    }
    // Only the backup flag may change: options the props do not describe stay, a pending change's too when it keeps
    // the volume at the path.
    const waiting = pending === undefined ? undefined : parseOptions(pending);
    const basis =
      waiting !== undefined && waiting.volume === volume && waiting.options["mp"] === mount.path
        ? waiting.options
        : parsed.options;
    const to = `${volume},${formatOptions(
      Record.toEntries({ ...basis, backup: flag(mount.backup ?? false) }),
    )}`;
    if (to !== pending) {
      found.push({
        key,
        // Proxmox VE 9 applies a mount point's backup flag to a running guest at once; anything else waits for the
        // restart. The running value itself only takes back a pending change.
        kind: to !== have && onlyBackupDiffers({ from: have, to }) ? "live" : "restart",
        from: pending,
        to,
      });
    }
    if (haveSize < mount.size)
      found.push({ key, kind: "resize", from: pending, to: `${mount.size}G` });
  });
  // Bind mounts, by path as mount points are: a new one is mounted at once, a changed one at the restart.
  Arr.forEach(binds, (bind, index) => {
    const existing = Option.orElse(Arr.get(bindsRunning, index).pipe(Option.flatten), () =>
      atPath(observedMounts, bind.path, (key) => !kept.has(key)),
    );
    if (Option.isNone(existing)) {
      // Pending at a key another one keeps: moved to a free key with the options it has there.
      const elsewhere = Option.filter(
        atPath(observedMounts, bind.path, () => true),
        (pending) => isBindVolume(pending.parsed.volume),
      );
      const to = Option.match(elsewhere, {
        onNone: () => bindOptions(bind),
        onSome: (pending) => withBind(pending.parsed.options, bind),
      });
      found.push({ key: freeKey(), kind: "live", from: undefined, to });
      return;
    }
    const { key, parsed } = existing.value;
    kept.add(key);
    const pending = text(observed[key]);
    if (pending !== undefined && sameBind(pending, bind)) return;
    // Options the props do not describe stay, a pending bind's too when it keeps the path.
    const waiting = pending === undefined ? undefined : parseOptions(pending);
    const basis =
      waiting !== undefined && isBindVolume(waiting.volume) && waiting.options["mp"] === bind.path
        ? waiting.options
        : isBindVolume(parsed.volume)
          ? parsed.options
          : {};
    const to = withBind(basis, bind);
    found.push({ key, kind: "restart", from: pending, to });
  });
  const removed = Arr.filter(observedMounts, (mount) => !kept.has(mount.key));
  Arr.forEach(
    Arr.sort(
      Arr.map(removed, (mount) => mount.key),
      Order.String,
    ),
    (key) => {
      // Removed from the props: detached at the next restart. Proxmox VE keeps the volume as an unused disk.
      found.push({ key, kind: "restart", from: value(key), to: undefined });
    },
  );

  // Devices, by path: a new one is passed in at once; a changed or removed one at the restart. The running guest's
  // come first, so a pending change can't move one to a second key.
  const devicesOf = (config: Observed) =>
    Arr.filterMap(Record.toEntries(config), ([key, raw]) => {
      const have = text(raw);
      if (!deviceKey.test(key) || have === undefined) return Result.failVoid;
      const parsed = parseOptions(have);
      return Result.succeed({ key, have, path: parsed.volume ?? parsed.options["path"] });
    });
  const observedDevices = devicesOf(observed);
  const runningDevices = running === undefined ? observedDevices : devicesOf(running);
  const keptDevices = new Set<string>();
  const devicesAt = (list: typeof observedDevices, path: string) =>
    Arr.findFirst(list, (item) => item.path === path && !keptDevices.has(item.key));
  const devices = props.devices ?? [];
  const devicesRunning = Arr.map(devices, (device) => {
    const match = devicesAt(runningDevices, device.path);
    Option.map(match, (m) => keptDevices.add(m.key));
    return match;
  });
  const takenDevices = new Set(
    Arr.map([...observedDevices, ...runningDevices], (device) => device.key),
  );
  let nextDevice = 0;
  Arr.forEach(devices, (device, index) => {
    const existing = Option.orElse(Arr.get(devicesRunning, index).pipe(Option.flatten), () =>
      devicesAt(observedDevices, device.path),
    );
    if (Option.isNone(existing)) {
      while (takenDevices.has(`dev${nextDevice}`)) nextDevice++;
      const key = `dev${nextDevice}`;
      takenDevices.add(key);
      keptDevices.add(key);
      // Pending at a key another one keeps: moved to a free key with the options it has there (`deny-write`, ...).
      const elsewhere = Arr.findFirst(observedDevices, (item) => item.path === device.path);
      const to = Option.match(elsewhere, {
        onNone: () => device.path,
        onSome: (pending) => pending.have,
      });
      found.push({ key, kind: "live", from: undefined, to });
      return;
    }
    const { key, have } = existing.value;
    keptDevices.add(key);
    const pending = value(key);
    const waiting = pending === undefined ? undefined : parseOptions(pending);
    if (waiting !== undefined && (waiting.volume ?? waiting.options["path"]) === device.path)
      return;
    // Back to the running device, with the options it has there: only its path is the props'.
    found.push({ key, kind: "restart", from: pending, to: have });
  });
  for (const { key } of observedDevices) {
    if (!keptDevices.has(key))
      found.push({ key, kind: "restart", from: value(key), to: undefined });
  }
  return found;
};

const networkKeys = ["name", "bridge", "ip", "gw", "tag", "hwaddr"] as const;

const sameOptions = (
  want: Readonly<Record<string, string>>,
  have: Readonly<Record<string, string>>,
  keys: ReadonlyArray<string>,
) => Arr.every(keys, (key) => want[key] === have[key]);

/** The tag that marks a guest as this resource's, so a lost state is rebuilt from the guest. */
export const ownerTag = (owner: {
  readonly stack: string;
  readonly stage: string;
  readonly fqn: string;
}): string =>
  `iae-${Str.slice(0, 16)(new Bun.CryptoHasher("sha256").update(`${owner.stack}/${owner.stage}/${owner.fqn}`).digest("hex"))}`;

/** The tags of a configuration (`a;b`). */
export const tags = (observed: Observed): ReadonlyArray<string> =>
  Arr.filter(Str.split(text(observed["tags"]) ?? "", /[;, ]/), Str.isNonEmpty);

/** The address without its prefix length, or `undefined` for DHCP. */
export const addressOf = (network: Network): string | undefined =>
  network.address === "dhcp" ? undefined : Str.split(network.address, "/")[0];
