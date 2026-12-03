// The local node: guests are dev-guest containers (images/dev-guest) on this computer's Docker, and the node behaves
// as Proxmox VE does where the resources can tell: a guest's configuration with pending changes, what applies to a
// running guest at once and what waits for a restart, and the token's privileges.
//
// What is real: the container, its hostname, memory, swap and CPU limits, whether it runs, and its restarts. What is
// only recorded: the network settings, nameservers, features, console mode and disks (a dev guest has Docker's
// address and its overlay filesystem). Each guest's configuration is a file in its container (/etc/pve-lxc.json),
// as Proxmox VE keeps it in /etc/pve. Guests search no domain (`--dns-search .`) and publish no ports.
import { fileURLToPath } from "node:url";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Random from "effect/Random";
import * as Record from "effect/Record";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Owner from "../Owner.ts";
import * as Process from "../Process.ts";
import { onlyBackupDiffers } from "./Config.ts";
import { ProxmoxForbidden, ProxmoxRequestFailed } from "./Errors.ts";
import { type Guest, type GuestStatus, type Pending, ProxmoxNode } from "./Node.ts";

export interface LocalNodeOptions {
  /** The Docker network guests join. `none` gives them no network. */
  readonly network: string;
  /**
   * Paths the emulated token has no privileges on (`/vms/200`), as a deeper Proxmox VE permission that replaces the
   * inherited one. Read on every call.
   */
  readonly denied: Effect.Effect<ReadonlyArray<string>>;
}

export const LocalNodeOptions = Context.Reference<LocalNodeOptions>(
  "infra-as-effect/Proxmox/Local/LocalNodeOptions",
  { defaultValue: () => ({ network: "none", denied: Effect.succeed([]) }) },
);

/** Every privilege the emulated token has on a path it is not denied. */
export const allPrivileges: ReadonlySet<string> = new Set([
  "Datastore.Allocate",
  "Datastore.AllocateSpace",
  "Datastore.Audit",
  "SDN.Use",
  "Sys.Audit",
  "VM.Allocate",
  "VM.Audit",
  "VM.Config.CPU",
  "VM.Config.Disk",
  "VM.Config.Memory",
  "VM.Config.Network",
  "VM.Config.Options",
  "VM.PowerMgmt",
]);

const imageDirectory = fileURLToPath(new URL("../../images/dev-guest", import.meta.url));

/** On every local guest container, with its node and vmid. */
const nodeLabel = "infra-as-effect.proxmox.node";
const vmidLabel = "infra-as-effect.proxmox.vmid";

/** The container of a guest. Node names keep runs apart: give each run its own. */
export const containerName = (guest: Guest) => `iae-pve-${guest.node}-${guest.vmid}`;

const configPath = "/etc/pve-lxc.json";

const ConfigFile = Schema.Struct({
  config: Schema.Record(Schema.String, Schema.String),
  /** Key to its new value, `null` to delete it at the next restart. */
  pending: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
type ConfigFile = typeof ConfigFile.Type;
const ConfigJson = Schema.fromJsonString(ConfigFile);

const State = Schema.Struct({
  Running: Schema.Boolean,
  Pid: Schema.Int,
  StartedAt: Schema.String,
});

/** Whether Proxmox VE applies `key: value` to a running container at once (see Config.ts). */
const liveKey = (key: string, value: string | undefined, file: ConfigFile) => {
  if (["hostname", "cores", "memory", "swap", "onboot", "tags", "description"].includes(key))
    return true;
  if (/^net\d+$/.test(key)) return true;
  if (!/^mp\d+$/.test(key)) return false;
  const current = file.config[key];
  return current === undefined
    ? value !== undefined
    : value !== undefined && onlyBackupDiffers({ from: current, to: value });
};

/** The number of the next disk of a guest: one past the highest any key names, so no volume name comes back. */
const nextDisk = (guest: Guest, file: ConfigFile) => {
  const pattern = new RegExp(`:vm-${guest.vmid}-disk-(\\d+)`);
  const numbers = Arr.filterMap(
    [...Record.values(file.config), ...Record.values(file.pending)],
    (value) => {
      const match = value === null ? null : pattern.exec(value);
      return match === null ? Result.failVoid : Result.succeed(Number(match[1]));
    },
  );
  return numbers.length === 0 ? 0 : Math.max(...numbers) + 1;
};

/** The configuration once `key` is deleted: a mount point's volume stays, as an unused disk (`unusedN`). */
const without = (config: Readonly<Record<string, string>>, key: string) => {
  const { [key]: removed, ...rest } = config;
  if (removed === undefined || !/^mp\d+$/.test(key)) return rest;
  const volume = Str.split(removed, ",")[0];
  let index = 0;
  while (rest[`unused${index}`] !== undefined) index++;
  return { ...rest, [`unused${index}`]: volume };
};

/** The configuration with its pending changes applied, as at a restart. */
const applyPending = (content: ConfigFile): Record<string, string> => {
  let config: Record<string, string> = { ...content.config };
  for (const [key, value] of Record.toEntries(content.pending)) {
    config = value === null ? without(config, key) : { ...config, [key]: value };
  }
  return config;
};

/**
 * Drops pending changes that change nothing, as Proxmox VE's `cleanup_pending` does after every update: a value
 * equal to the current one, a deletion of a key that is not there.
 */
const cleanupPending = (content: ConfigFile): ConfigFile => ({
  config: content.config,
  pending: Record.filter(content.pending, (value, key) =>
    value === null ? content.config[key] !== undefined : content.config[key] !== value,
  ),
});

/** A disk's value with another size. */
const withSize = (value: string, size: string) =>
  Arr.join(
    Arr.map(Str.split(value, ","), (option) =>
      Str.startsWith("size=")(option) ? `size=${size}` : option,
    ),
    ",",
  );

/** `local-lvm:8` (a new volume, as the create call takes it) as Proxmox VE stores it. */
const allocate = (guest: Guest, value: string, disk: number) => {
  const items = Str.split(value, ",");
  const match = /^([^:]+):(\d+)$/.exec(items[0]);
  if (match === null) return value;
  const [, storage = "", size = ""] = match;
  return Arr.join(
    [`${storage}:vm-${guest.vmid}-disk-${disk}`, ...Arr.drop(items, 1), `size=${size}G`],
    ",",
  );
};

const randomMac = Effect.gen(function* () {
  const bytes = yield* Effect.forEach(
    Arr.makeBy(3, () => 0),
    () => Random.nextIntBetween(0, 255),
    {
      concurrency: 1,
    },
  );
  return Arr.join(
    [
      "BC",
      "24",
      "11",
      ...Arr.map(bytes, (byte) => Str.toUpperCase(Str.padStart(byte.toString(16), 2, "0"))),
    ],
    ":",
  );
});

const failed = (guest: Guest, operation: string) => (cause: { readonly message: string }) =>
  ProxmoxRequestFailed.make({ node: guest.node, operation, reason: cause.message });

const withPending = (content: ConfigFile): Record<string, string> => {
  const config: Record<string, string> = { ...content.config };
  for (const [key, value] of Record.toEntries(content.pending)) {
    if (value === null) delete config[key];
    else config[key] = value;
  }
  return config;
};

export const LocalNode: Layer.Layer<
  ProxmoxNode,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> = Layer.effect(
  ProxmoxNode,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const options = yield* LocalNodeOptions;
    const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
    // What killed runs left: their finalizers never ran.
    yield* Owner.sweep.pipe(Effect.orDie);
    const owner = yield* Owner.labelValue.pipe(Effect.orDie);
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: yield* Owner.prefix("iae-pve-local").pipe(Effect.orDie) })
      .pipe(Effect.orDie);

    const docker = (args: ReadonlyArray<string>) =>
      Process.run("docker", args).pipe(Effect.map(Str.trim), Effect.provideContext(context));

    // Built once per provider, by ID: a concurrent build of another image changes nothing here.
    const image = yield* Effect.cached(docker(["build", "--quiet", imageDirectory]));

    /** Fails as Proxmox VE does when the token is denied the guest's path. */
    const checkAccess = (guest: Guest, operation: string) =>
      options.denied.pipe(
        Effect.flatMap((denied) => {
          const guestPath = `/vms/${guest.vmid}`;
          return denied.includes(guestPath) || denied.includes("/vms")
            ? Effect.fail(
                ProxmoxForbidden.make({
                  node: guest.node,
                  operation: `${operation} of guest ${guest.vmid}`,
                  reason: `Permission check failed (${guestPath}, VM.Audit)`,
                }),
              )
            : Effect.void;
        }),
      );

    /** The container's state, or `undefined` when there is no container for the guest. */
    const inspect = (guest: Guest) =>
      Process.exec("docker", ["inspect", "--format", "{{json .State}}", containerName(guest)]).pipe(
        Effect.provideContext(context),
        Effect.flatMap((output) =>
          output.exitCode !== 0 && /no such (object|container)/i.test(output.stderr)
            ? Effect.undefined
            : output.exitCode !== 0
              ? Effect.fail({ message: output.stderr })
              : Schema.decodeEffect(Schema.fromJsonString(State))(Str.trim(output.stdout)),
        ),
        Effect.mapError(failed(guest, `inspecting guest ${guest.vmid}`)),
      );

    /** A file of its own for each call: plans read a guest from several fibers at once. */
    const scratchFile = (name: string) =>
      Random.nextIntBetween(0, 0xffff_ffff).pipe(
        Effect.map((id) => path.join(directory, `${name}-${id.toString(16)}.json`)),
      );

    const readFile = (guest: Guest) =>
      Effect.gen(function* () {
        const name = containerName(guest);
        const target = yield* scratchFile(name);
        yield* docker(["cp", `${name}:${configPath}`, target]);
        const content = yield* fs.readFileString(target);
        yield* fs.remove(target);
        return yield* Schema.decodeEffect(ConfigJson)(content);
      }).pipe(Effect.mapError(failed(guest, `reading the configuration of guest ${guest.vmid}`)));

    const writeFile = (guest: Guest, content: ConfigFile) =>
      Effect.gen(function* () {
        const name = containerName(guest);
        const source = yield* scratchFile(name);
        const json = yield* Schema.encodeEffect(ConfigJson)(content);
        yield* fs.writeFileString(source, json);
        yield* docker(["cp", source, `${name}:${configPath}`]);
        yield* fs.remove(source);
      }).pipe(Effect.mapError(failed(guest, `writing the configuration of guest ${guest.vmid}`)));

    /** Applies the configuration's hostname and limits to the running container. */
    const applyRuntime = (guest: Guest, config: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const name = containerName(guest);
        const memory = Number(config["memory"] ?? "512");
        const swap = Number(config["swap"] ?? "0");
        yield* docker([
          "update",
          "--memory",
          `${memory}m`,
          "--memory-swap",
          `${memory + swap}m`,
          "--cpus",
          config["cores"] ?? "1",
          name,
        ]);
        const state = yield* inspect(guest);
        if (state?.Running === true && config["hostname"] !== undefined) {
          yield* docker(["exec", name, "hostname", config["hostname"]]);
        }
      }).pipe(Effect.mapError(failed(guest, `applying the configuration of guest ${guest.vmid}`)));

    const existing = (guest: Guest) =>
      inspect(guest).pipe(
        Effect.filterOrFail(
          (state) => state !== undefined,
          () =>
            ProxmoxRequestFailed.make({
              node: guest.node,
              operation: `guest ${guest.vmid}`,
              reason: `Configuration file 'nodes/${guest.node}/lxc/${guest.vmid}.conf' does not exist`,
            }),
        ),
      );

    const status = (guest: Guest) =>
      Effect.gen(function* () {
        const state = yield* existing(guest);
        const now = yield* Clock.currentTimeMillis;
        const result: GuestStatus = {
          running: state.Running,
          pid: state.Running ? state.Pid : undefined,
          uptime: state.Running
            ? Math.max(0, Math.floor((now - Date.parse(state.StartedAt)) / 1000))
            : 0,
        };
        return result;
      });

    return ProxmoxNode.of({
      privileges: (_node, privilegePath) =>
        options.denied.pipe(
          Effect.map((denied) =>
            denied.includes(privilegePath) ? new Set<string>() : allPrivileges,
          ),
        ),

      config: (guest, { current }) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, "reading the configuration");
          if ((yield* inspect(guest)) === undefined) return undefined;
          const content = yield* readFile(guest);
          return current ? content.config : withPending(content);
        }),

      pending: (guest) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, "reading the pending changes");
          const content = yield* readFile(guest);
          return Arr.map(Record.toEntries(content.pending), ([key, value]): Pending => ({
            key,
            value: content.config[key],
            pending: value ?? undefined,
          }));
        }),

      status: (guest) =>
        checkAccess(guest, "reading the status").pipe(Effect.andThen(status(guest))),

      address: (guest) =>
        docker([
          "inspect",
          "--format",
          "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
          containerName(guest),
        ]).pipe(
          Effect.mapBoth({
            onSuccess: (output) =>
              // The `none` network reports `invalid`, not an address.
              Option.getOrUndefined(
                Arr.findFirst(Str.split(output, " "), (item) => /^\d+(\.\d+){3}$/.test(item)),
              ),
            onFailure: failed(guest, `reading the address of guest ${guest.vmid}`),
          }),
        ),

      create: (guest, _template, config) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, "creating");
          const before = yield* inspect(guest);
          yield* before === undefined
            ? Effect.void
            : ProxmoxRequestFailed.make({
                node: guest.node,
                operation: `creating guest ${guest.vmid}`,
                reason: `CT ${guest.vmid} already exists on node '${guest.node}'`,
              });
          const stored: Record<string, string> = Record.map(config, (value) => `${value}`);
          let disk = 0;
          for (const key of [
            "rootfs",
            ...Arr.sort(
              Arr.filter(Record.keys(stored), (k) => /^mp\d+$/.test(k)),
              Order.String,
            ),
          ]) {
            const value = stored[key];
            if (value !== undefined) stored[key] = allocate(guest, value, disk++);
          }
          const net = stored["net0"];
          if (net !== undefined && !Str.includes("hwaddr=")(net)) {
            stored["net0"] = `${net},hwaddr=${yield* randomMac},type=veth`;
          }
          stored["ostype"] = "alpine";
          stored["arch"] = "amd64";
          const name = containerName(guest);
          const imageId = yield* image.pipe(
            Effect.mapError(failed(guest, "building the dev-guest image")),
          );
          yield* docker([
            "create",
            "--privileged",
            "--name",
            name,
            "--hostname",
            stored["hostname"] ?? name,
            "--label",
            `${nodeLabel}=${guest.node}`,
            "--label",
            `${vmidLabel}=${guest.vmid}`,
            "--label",
            `${Owner.label}=${owner}`,
            "--network",
            options.network,
            "--dns-search",
            ".",
            // Docker's data inside the guest: overlayfs cannot hold it.
            "--mount",
            "type=volume,destination=/var/lib/docker",
            imageId,
          ]).pipe(Effect.mapError(failed(guest, `creating guest ${guest.vmid}`)));
          yield* writeFile(guest, { config: stored, pending: {} });
          yield* applyRuntime(guest, stored);
        }),

      update: (guest, set, remove, revert) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, "changing the configuration");
          const state = yield* existing(guest);
          const content = yield* readFile(guest);
          let config: Record<string, string> = { ...content.config };
          const pending: Record<string, string | null> = { ...content.pending };
          let disk = nextDisk(guest, content);
          for (const [key, raw] of Record.toEntries(set)) {
            const value =
              /^mp\d+$/.test(key) && config[key] === undefined ? allocate(guest, raw, disk++) : raw;
            if (!state.Running || liveKey(key, value, content)) {
              config[key] = value;
              delete pending[key];
            } else {
              pending[key] = value;
            }
          }
          for (const key of revert) delete pending[key];
          for (const key of remove) {
            if (!state.Running || (liveKey(key, undefined, content) && !/^mp\d+$/.test(key))) {
              config = without(config, key);
              delete pending[key];
            } else if (config[key] !== undefined) {
              pending[key] = null;
            }
            // A running guest without the key: Proxmox VE 9.3 changes nothing, not even a pending value for it.
          }
          // Docker first: a failed `docker update` leaves the file as it was, so a retry tries again.
          yield* applyRuntime(guest, config);
          yield* writeFile(guest, cleanupPending({ config, pending }));
        }),

      resize: (guest, disk, size) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, `resizing ${disk}`);
          const content = yield* readFile(guest);
          const value = content.config[disk];
          if (value === undefined) {
            return yield* ProxmoxRequestFailed.make({
              node: guest.node,
              operation: `resizing ${disk} of guest ${guest.vmid}`,
              reason: `unable to find disk ${disk}`,
            });
          }
          // The pending value of the disk too, as Proxmox VE does: the restart that applies it keeps the new size.
          const waiting = content.pending[disk];
          return yield* writeFile(guest, {
            config: { ...content.config, [disk]: withSize(value, size) },
            pending:
              waiting === undefined || waiting === null
                ? content.pending
                : { ...content.pending, [disk]: withSize(waiting, size) },
          });
        }),

      start: (guest) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, "starting");
          yield* docker(["start", containerName(guest)]).pipe(
            Effect.mapError(failed(guest, `starting guest ${guest.vmid}`)),
          );
          const content = yield* readFile(guest);
          yield* applyRuntime(guest, content.config);
        }),

      reboot: (guest) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, "restarting");
          const content = yield* readFile(guest);
          const applied = applyPending(content);
          yield* writeFile(guest, { config: applied, pending: {} });
          yield* docker(["restart", "--time", "30", containerName(guest)]).pipe(
            Effect.mapError(failed(guest, `restarting guest ${guest.vmid}`)),
          );
          yield* applyRuntime(guest, applied);
        }),

      stop: (guest) =>
        Effect.gen(function* () {
          yield* checkAccess(guest, "shutting down");
          const content = yield* readFile(guest);
          yield* docker(["stop", "--time", "30", containerName(guest)]).pipe(
            Effect.mapError(failed(guest, `shutting down guest ${guest.vmid}`)),
          );
          // Pending changes apply when a guest stops, as on Proxmox VE.
          yield* writeFile(guest, { config: applyPending(content), pending: {} });
        }),

      destroy: (guest) =>
        checkAccess(guest, "deleting").pipe(
          Effect.andThen(
            docker(["rm", "--force", "--volumes", containerName(guest)]).pipe(
              Effect.mapError(failed(guest, `deleting guest ${guest.vmid}`)),
            ),
          ),
          Effect.asVoid,
        ),
    });
  }),
);
