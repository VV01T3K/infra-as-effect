// A guest's props as Proxmox VE configuration keys, and what changing each key takes on a running container. The
// provider uses it to plan and to apply; the local node uses it to behave as Proxmox VE does. Pure: no calls.
//
// What Proxmox VE 9 applies to a running container at once (PVE::LXC::Config's hotplug, checked against the check
// stage): hostname, cores, memory, swap, onboot, tags, a network interface, a new mount point, a bigger disk. It
// keeps everything else as a pending change until the container restarts: features, nameserver, the console
// mode, changes to an existing mount point and removing one. Some things only a new container can change.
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
  /** Absolute path in the guest. */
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
   * Changing it replaces the guest.
   * @default true
   */
  unprivileged?: boolean;
  /** Only nesting: Proxmox VE lets only root@pam set the others. */
  features?: { nesting?: boolean };
  mountPoints?: ReadonlyArray<MountPoint>;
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

/** `a=1,b=2` as `{ a: "1", b: "2" }`; a leading item without `=` is returned as `volume`. */
const parseOptions = (value: string) => {
  const items = Str.split(value, ",");
  const head = Arr.head(items).pipe(Option.getOrElse(() => ""));
  const volume = Str.includes("=")(head) ? undefined : head;
  const options = Record.fromEntries(
    Arr.filterMap(volume === undefined ? items : Arr.drop(items, 1), (item) => {
      const match = /^([^=]*)=(.*)$/.exec(item);
      return match === null
        ? Result.failVoid
        : Result.succeed([match[1] ?? "", match[2] ?? ""] as const);
    }),
  );
  return { volume, options };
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
    const mounts = props.mountPoints ?? [];
    for (const mount of mounts) {
      if (!Str.startsWith("/")(mount.path) || mount.path === "/") {
        return yield* invalid("mountPoints", `${mount.path} is not an absolute path below /`);
      }
      if (!positive(mount.size))
        return yield* invalid("mountPoints", `${mount.path}: size must be above 0`);
    }
    if (Arr.dedupe(Arr.map(mounts, (mount) => mount.path)).length !== mounts.length) {
      return yield* invalid("mountPoints", "two mount points have the same path");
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
  Arr.forEach(props.mountPoints ?? [], (mount, index) => {
    config[`mp${index}`] = mountOptions(`${mount.storage}:${mount.size}`, mount, undefined);
  });
  return config;
};

const mountKey = /^mp(\d+)$/;

/**
 * What differs between `props` and `observed`, and how each difference reaches a running guest. Keys the props do
 * not describe (description, tags, other features than nesting) are left alone.
 */
export const changes = ({
  props,
  observed,
}: {
  readonly props: LxcProps;
  readonly observed: Observed;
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
    found.push({ key: "nameserver", kind: "restart", from: haveNameserver, to: nameserver });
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

  const mounts = props.mountPoints ?? [];
  Arr.forEach(mounts, (mount, index) => {
    const key = `mp${index}`;
    const have = value(key);
    if (have === undefined) {
      found.push({
        key,
        kind: "live",
        from: undefined,
        to: mountOptions(`${mount.storage}:${mount.size}`, mount, undefined),
      });
      return;
    }
    const parsed = parseOptions(have);
    const volume = parsed.volume ?? "";
    const haveSize = gibibytes(parsed.options["size"]) ?? 0;
    if (Str.split(volume, ":")[0] !== mount.storage || haveSize > mount.size) {
      found.push({
        key,
        kind: "replace",
        from: have,
        to: mountOptions(`${mount.storage}:${mount.size}`, mount, undefined),
      });
      return;
    }
    if (
      parsed.options["mp"] !== mount.path ||
      (parsed.options["backup"] ?? "0") !== flag(mount.backup ?? false)
    ) {
      found.push({
        key,
        kind: "restart",
        from: have,
        to: mountOptions(volume, mount, parsed.options["size"]),
      });
    }
    if (haveSize < mount.size)
      found.push({ key, kind: "resize", from: have, to: `${mount.size}G` });
  });
  const extra = Arr.filter(Record.keys(observed), (key) => {
    const match = mountKey.exec(key);
    return match !== null && Number(match[1]) >= mounts.length;
  });
  Arr.forEach(Arr.sort(extra, Order.String), (key) => {
    // Removed from the props: detached at the next restart. Proxmox VE keeps the volume as an unused disk.
    found.push({ key, kind: "restart", from: value(key), to: undefined });
  });
  return found;
};

const networkKeys = ["name", "bridge", "ip", "gw", "tag", "hwaddr"] as const;

const sameOptions = (
  want: Readonly<Record<string, string>>,
  have: Readonly<Record<string, string>>,
  keys: ReadonlyArray<string>,
) => Arr.every(keys, (key) => want[key] === have[key]);

/**
 * Whether Proxmox VE applies `change` to a running container at once. The local node behaves the same way; the
 * live node does what Proxmox VE does, which this mirrors.
 */
export const appliesLive = (change: Change): boolean =>
  change.kind === "live" || change.kind === "resize";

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
