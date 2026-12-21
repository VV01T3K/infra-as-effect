import * as Docker from "@alchemy.run/docker";
import type { InputProps } from "alchemy/Input";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Host from "../providers/Host/index.ts";
import * as Proxmox from "../providers/Proxmox/index.ts";
import type { Target, Value } from "../Target.ts";

/** A guest the lab logs in to always runs: `started` isn't one of its props. */
export interface GuestProps extends Omit<Proxmox.LxcProps, "started"> {
  /** Its Proxmox machine, as SSH names it: the guest's SSH server is set up through it. */
  readonly machine: string;
  /** The names it is reached by over SSH, its host certificate's; the first is its `host`. */
  readonly names: ReadonlyArray<string>;
}

/** A container guest anything can log in to with the lab CA's certificates. */
export interface Guest {
  readonly guest: Proxmox.LxcGuest;
  /** SSH destination: settles once its SSH server takes the CA's certificates. */
  readonly host: Output.Output<string>;
}

/**
 * A container guest (`Proxmox.Lxc`) with its SSH server set up through its machine (`Proxmox.LxcSsh`): what every
 * other step in it logs in to.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const lxc = (id: string, props: InputProps<GuestProps>) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { machine, names, ...lxcProps } = props;
      // As `Proxmox.Lxc` declares it, with the restart at hand: the SSH setup waits for the guest and its restart.
      const guest = yield* Proxmox.LxcGuest("guest", lxcProps);
      const restart = yield* Proxmox.LxcRestart("guest-restart", { ...lxcProps, guest });
      // Mapped: a resource handed on as it is reaches a dependent as its stable attributes while it updates, with no
      // edge to wait on. Through `Function.pipe`: Alchemy's resource proxy has no `pipe` method at run time.
      const sshd = yield* Proxmox.LxcSsh("ssh", {
        machine,
        guest: Function.pipe(
          Output.of(guest),
          Output.map((attributes) => attributes),
        ),
        restart: Function.pipe(
          Output.of(restart),
          Output.map((attributes) => attributes),
        ),
        names,
      });
      // Its DNS servers at once, when asked to: otherwise a change of them waits for the restart above.
      if (lxcProps.liveDns === true) {
        yield* Proxmox.LxcDns("dns", {
          machine,
          guest: Function.pipe(
            Output.of(guest),
            Output.map((attributes) => attributes),
          ),
          ...(lxcProps.nameservers === undefined ? {} : { nameservers: lxcProps.nameservers }),
        });
      }
      return { guest, host: sshd.host } satisfies Guest;
    }),
  );

/**
 * Lets Docker measure its containers: cgroup v2 hands controllers to child groups only from a group with no processes,
 * and in an LXC every process starts in the top one, so Docker gets no memory controller and reports 0 B. This moves
 * them into a child group, then hands every controller down (as Docker's own docker-in-docker image does).
 */
const cgroupDelegation = `#!/sbin/openrc-run
# Managed by infra-as-effect (src/Guests/Guest.ts): lets Docker measure its containers' memory, CPU and I/O.

description="Hands cgroup controllers down to child groups, for Docker"

depend() {
\tbefore docker
}

start() {
\tebegin "Handing cgroup controllers down to child groups"
\troot=/sys/fs/cgroup
\tmkdir -p "$root/init"
\t# New processes can appear while moving, so try a few times.
\tfor attempt in 1 2 3 4 5; do
\t\tfor pid in $(cat "$root/cgroup.procs"); do
\t\t\techo "$pid" > "$root/init/cgroup.procs" 2>/dev/null
\t\tdone
\t\tsed -e 's/ / +/g' -e 's/^/+/' "$root/cgroup.controllers" > "$root/cgroup.subtree_control" 2>/dev/null && break
\t\tsleep 1
\tdone
\tgrep -qw memory "$root/cgroup.subtree_control"
\teend $?
}
`;

/** Docker's default log files grow forever: `local` keeps them compressed, about 100 MB per container. */
const daemonJson = `{
  "log-driver": "local"
}
`;

/**
 * Docker in an Alpine guest (unprivileged, with nesting): Docker, the cgroup delegation
 * it needs in an LXC, and its settings. Returns the guest's `host` once its engine runs; `target` reaches the engine.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const dockerHost = (id: string, props: { readonly host: Value<string> }) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { host } = props;
      // Proxmox's Alpine template has the community repository, which has Docker, on.
      const docker = yield* Host.Package("docker", { host, name: "docker" });
      const delegation = yield* Host.File("cgroup-delegation", {
        host: docker.host,
        path: "/etc/init.d/cgroup-delegation",
        content: cgroupDelegation,
        mode: "0755",
      });
      const delegated = yield* Host.Service("cgroup-delegation-service", {
        host: delegation.host,
        name: "cgroup-delegation",
        restartOn: [delegation.revision],
      });
      // The package doesn't make it.
      const settingsDirectory = yield* Host.Command("settings-directory", {
        host: docker.host,
        run: "mkdir -p /etc/docker",
        check: "[ -d /etc/docker ]",
        undo: "rmdir /etc/docker",
      });
      const settings = yield* Host.File("settings", {
        host: settingsDirectory.host,
        path: "/etc/docker/daemon.json",
        content: daemonJson,
      });
      // Restarted for new settings and for the cgroup delegation: running containers keep their old groups.
      const engine = yield* Host.Service("engine", {
        host: Output.map(Output.all(delegated.host, settings.host), ([, settled]) => settled),
        name: "docker",
        restartOn: [settings.revision, delegation.revision],
      });
      return { host: engine.host };
    }),
  );

/**
 * A component's target on a Docker host at `host`, its SSH name: its engine as a `Docker.Context` over the same SSH.
 * Use it in a stack deployed after the one that sets the host up (`dockerHost`).
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const target = (id: string, host: string) =>
  Docker.Context(id, { docker: `host=ssh://root@${host}` }).pipe(
    Effect.map((context): Target => ({ host, context })),
  );
