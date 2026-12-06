import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import {
  quote,
  type RemoteCommandError,
  type SshClient,
  type SshConnectionError,
} from "../../lib/Ssh/SshClient.ts";
import { UnexpectedOutput, UnsupportedHost } from "./Errors.ts";

/** A service as its init system shows it; `exists` is false when there is no such service. */
export type Observed =
  | { readonly exists: false }
  | { readonly exists: true; readonly enabled: boolean; readonly running: boolean };

export interface InitSystem {
  readonly name: "openrc" | "systemd";
  readonly observe: (
    name: string,
  ) => Effect.Effect<Observed, SshConnectionError | UnexpectedOutput>;
  /** Starts at boot, or not. */
  readonly enable: (
    name: string,
    enabled: boolean,
  ) => Effect.Effect<void, SshConnectionError | RemoteCommandError>;
  /** Starts the service, or restarts it if it runs. Returns the command's exit code and output. */
  readonly restart: (
    name: string,
  ) => Effect.Effect<
    { readonly exitCode: number; readonly output: string },
    SshConnectionError | RemoteCommandError
  >;
  readonly stop: (name: string) => Effect.Effect<void, SshConnectionError | RemoteCommandError>;
}

const parse = Effect.fnUntraced(function* (host: string, script: string, stdout: string) {
  const state = Str.trim(stdout);
  if (state === "missing") return { exists: false } satisfies Observed;
  const match = /^(yes|no) (yes|no)$/.exec(state);
  if (match === null)
    return yield* UnexpectedOutput.make({ host, command: script, output: stdout });
  return {
    exists: true,
    enabled: match[1] === "yes",
    running: match[2] === "yes",
  } satisfies Observed;
});

const openRc = (ssh: SshClient["Service"], host: string): InitSystem => ({
  name: "openrc",
  observe: Effect.fnUntraced(function* (name: string) {
    const script = Arr.join(
      [
        `n=${quote(name)}`,
        `rc-service --exists "$n" || { echo missing; exit 0; }`,
        `e=no; [ -e "/etc/runlevels/default/$n" ] && e=yes`,
        `r=no; rc-service --quiet "$n" status && r=yes`,
        `echo "$e $r"`,
      ],
      "\n",
    );
    const output = yield* ssh.exec(host, script);
    if (output.exitCode !== 0) {
      return yield* UnexpectedOutput.make({ host, command: script, output: output.stderr });
    }
    return yield* parse(host, script, output.stdout);
  }),
  enable: (name, enabled) =>
    ssh
      .run(host, `rc-update ${enabled ? "add" : "del"} ${quote(name)} default`)
      .pipe(Effect.asVoid),
  restart: (name) =>
    ssh.exec(host, `rc-service ${quote(name)} restart`).pipe(
      Effect.map((output) => ({
        exitCode: output.exitCode,
        output: `${output.stdout}${output.stderr}`,
      })),
    ),
  stop: (name) => ssh.run(host, `rc-service ${quote(name)} stop`).pipe(Effect.asVoid),
});

/** systemd's unit of the service: `name` without a suffix is a `.service`. */
const unit = (name: string) => quote(`${name}.service`);

const systemd = (ssh: SshClient["Service"], host: string): InitSystem => ({
  name: "systemd",
  observe: Effect.fnUntraced(function* (name: string) {
    // "enabled" only: static units (started by others) and generated ones have no boot setting to change.
    const script = Arr.join(
      [
        `s=$(systemctl show --property=LoadState,UnitFileState,ActiveState -- ${unit(name)}) || exit`,
        `case "$s" in *LoadState=not-found*) echo missing; exit 0 ;; esac`,
        `e=no; case "$s" in *UnitFileState=enabled*) e=yes ;; esac`,
        `r=no; case "$s" in *ActiveState=active*|*ActiveState=reloading*) r=yes ;; esac`,
        `echo "$e $r"`,
      ],
      "\n",
    );
    const output = yield* ssh.exec(host, script);
    if (output.exitCode !== 0) {
      return yield* UnexpectedOutput.make({ host, command: script, output: output.stderr });
    }
    return yield* parse(host, script, output.stdout);
  }),
  enable: (name, enabled) =>
    ssh
      .run(host, `systemctl --quiet ${enabled ? "enable" : "disable"} -- ${unit(name)}`)
      .pipe(Effect.asVoid),
  // A unit file or drop-in written since systemd last read them takes effect with this start.
  restart: (name) =>
    ssh
      .exec(
        host,
        Arr.join(
          [
            `[ "$(systemctl show --property=NeedDaemonReload --value -- ${unit(name)})" = no ] || systemctl daemon-reload || exit`,
            `systemctl restart -- ${unit(name)}`,
          ],
          "\n",
        ),
      )
      .pipe(
        Effect.map((output) => ({
          exitCode: output.exitCode,
          output: `${output.stdout}${output.stderr}`,
        })),
      ),
  stop: (name) => ssh.run(host, `systemctl stop -- ${unit(name)}`).pipe(Effect.asVoid),
});

/** The init system `host` runs. */
export const detect = Effect.fnUntraced(function* (ssh: SshClient["Service"], host: string) {
  const script =
    "if [ -d /run/systemd/system ]; then echo systemd; elif command -v rc-service >/dev/null; then echo openrc; fi";
  const output = yield* ssh.exec(host, script);
  if (output.exitCode === 0 && output.stdout === "systemd\n") return systemd(ssh, host);
  if (output.exitCode === 0 && output.stdout === "openrc\n") return openRc(ssh, host);
  return yield* UnsupportedHost.make({
    host,
    message: `${host} has no init system this provider drives (OpenRC, systemd)`,
  });
});
