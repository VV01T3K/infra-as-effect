import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { RemoteCommandError, type SshClient } from "../../lib/Ssh/SshClient.ts";

/**
 * Runs `script` as root in the guest `vmid` of `machine`, with `pct exec` over the machine's SSH: what it printed, or that
 * the guest is stopped or absent. That is asked only when the script fails: `pct` takes a second to start, and longer on a busy machine.
 */
export const inGuest = Effect.fnUntraced(function* (options: {
  readonly ssh: SshClient["Service"];
  readonly machine: string;
  readonly vmid: number;
  readonly script: string;
}) {
  const { ssh, machine, vmid, script } = options;
  const command = `pct exec ${vmid} -- sh -s`;
  const output = yield* ssh.exec(machine, command, { stdin: script });
  if (output.exitCode === 0) {
    return { state: "running", stdout: output.stdout } as const;
  }
  // `pct status` fails for an absent guest, and for nothing else expected.
  const asked = `pct status ${vmid}`;
  const status = yield* ssh.exec(machine, asked);
  if (status.exitCode !== 0) {
    if (Str.includes("does not exist")(status.stderr)) return { state: "absent" } as const;
    return yield* RemoteCommandError.make({
      host: machine,
      command: asked,
      exitCode: status.exitCode,
      stderr: status.stderr,
    });
  }
  if (!Str.includes("status: running")(status.stdout)) return { state: "stopped" } as const;
  return yield* RemoteCommandError.make({
    host: machine,
    command,
    exitCode: output.exitCode,
    stderr: output.stderr,
  });
});
