import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { quote, RemoteCommandError, SshClient } from "../../lib/Ssh/SshClient.ts";
import { InvalidLxcProps } from "./Errors.ts";
import type { LxcAttributes } from "./LxcGuest.ts";
import type { SshProviders } from "./Providers.ts";

export interface LxcDnsProps {
  /** The Proxmox machine the guest runs on, as SSH names it: `pct exec` runs there, as root. */
  machine: string;
  /** The guest (`LxcGuest`), the whole resource: the write waits for the guest's own changes. */
  guest: LxcAttributes;
  /** The guest's DNS servers, as its configuration has them: at least one. */
  nameservers?: ReadonlyArray<string>;
}

export interface LxcDnsAttributes {
  machine: string;
  vmid: number;
  nameservers: ReadonlyArray<string>;
}

/**
 * A running container guest's DNS servers, written into the Proxmox VE section of its `/etc/resolv.conf` at once.
 * Proxmox VE writes that section only when the guest starts, so a changed `nameservers` would wait for a restart;
 * the guest's configuration then holds the same servers, and a later start changes nothing. A stopped guest is left
 * to its next start. Declared by `Guests.lxc` for a guest with `liveDns`.
 */
export interface LxcDns extends Resource<
  "Proxmox.LxcDns",
  LxcDnsProps,
  LxcDnsAttributes,
  never,
  SshProviders
> {}

export const LxcDns = Resource<LxcDns>("Proxmox.LxcDns");

const begin = "# --- BEGIN PVE ---";
const end = "# --- END PVE ---";

/** The nameservers of the Proxmox VE section, one per line. */
const read = `awk '$0 == "${begin}" { inside = 1; next } $0 == "${end}" { inside = 0 } inside && $1 == "nameserver" { print $2 }' /etc/resolv.conf`;

/** Rewrites the section's nameservers; fails when there is no section, which Proxmox VE writes for any `nameserver`. */
const write = (nameservers: ReadonlyArray<string>) => `set -e
f=/etc/resolv.conf
grep -qxF ${quote(begin)} "$f" || { echo "no Proxmox VE section in $f" >&2; exit 1; }
tmp=$(mktemp)
awk -v servers=${quote(Arr.join(nameservers, " "))} '
BEGIN { n = split(servers, wanted, " ") }
$0 == "${begin}" { inside = 1; print; next }
inside && $1 == "nameserver" { next }
$0 == "${end}" { for (i = 1; i <= n; i++) print "nameserver " wanted[i]; inside = 0 }
{ print }
' "$f" > "$tmp"
cat "$tmp" > "$f"
rm -f "$tmp"`;

const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const validMachine = /^[A-Za-z0-9._-]+$/;

const validate = (props: LxcDnsProps) =>
  props.nameservers !== undefined &&
  Arr.isArrayNonEmpty([...props.nameservers]) &&
  Arr.every(props.nameservers, (server) => ipv4.test(server)) &&
  validMachine.test(props.machine)
    ? Effect.succeed({ ...props, nameservers: props.nameservers })
    : InvalidLxcProps.make({
        vmid: props.guest.vmid,
        prop: "nameservers",
        reason: `name at least one IPv4 DNS server, on a machine named by letters, digits, . _ - (got ${Arr.join(props.nameservers ?? [], ", ")} on ${props.machine})`,
      });

export const LxcDnsProvider = Provider.effect(
  LxcDns,
  Effect.gen(function* () {
    const ssh = yield* SshClient;

    /** The servers the running guest uses now, or `undefined` when it isn't running. */
    const observe = Effect.fnUntraced(function* (machine: string, vmid: number) {
      const command = `pct status ${vmid}`;
      const status = yield* ssh.exec(machine, command);
      if (status.exitCode !== 0) {
        return yield* RemoteCommandError.make({
          host: machine,
          command,
          exitCode: status.exitCode,
          stderr: status.stderr,
        });
      }
      if (!Str.includes("status: running")(status.stdout)) return undefined;
      const found = yield* ssh.run(machine, `pct exec ${vmid} -- sh -s`, { stdin: read });
      return Arr.filter(Str.split(Str.trim(found), "\n"), Str.isNonEmpty);
    });

    return LxcDns.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["machine", "vmid"],

      diff: Effect.fn(function* ({ news }) {
        if (!isResolved(news)) return { action: "update", stables: [] } as const;
        const props = yield* validate(news);
        const held = yield* observe(props.machine, props.guest.vmid);
        return held === undefined || Arr.join(held, " ") === Arr.join(props.nameservers, " ")
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: [] } as const);
      }),

      reconcile: Effect.fn(function* ({ news }) {
        const props = yield* validate(news);
        const { vmid } = props.guest;
        const held = yield* observe(props.machine, vmid);
        if (held !== undefined && Arr.join(held, " ") !== Arr.join(props.nameservers, " ")) {
          yield* ssh.run(props.machine, `pct exec ${vmid} -- sh -s`, {
            stdin: write(props.nameservers),
          });
        }
        return { machine: props.machine, vmid, nameservers: [...props.nameservers] };
      }),

      // The guest keeps what it has: its configuration's servers, which its next start writes anyway.
      delete: () => Effect.void,
    });
  }),
);
