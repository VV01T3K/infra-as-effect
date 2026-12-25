import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Owner from "../lib/Owner.ts";
import { SshClient } from "../lib/Ssh/SshClient.ts";
import { database, socket } from "./Database.ts";

/** The database's socket didn't come through SSH. */
export class StateUnreachable extends Schema.TaggedError<
  StateUnreachable,
  { readonly brand: unique symbol }
>()("StateUnreachable", { host: Schema.String }) {
  override get message() {
    return `the state's database on ${this.host} can't be reached over SSH`;
  }
}

/**
 * The state's database on `host` (`StateDatabase`), for the enclosing scope: its socket, forwarded to one in a directory
 * only this user may enter. Returns `STATE_DATABASE_URL`'s value.
 */
export const connection = Effect.fn("State.connection")(function* (host: string) {
  const ssh = yield* SshClient;
  const fs = yield* FileSystem.FileSystem;
  // Under /tmp, not $TMPDIR: a socket's path must fit in a Unix socket address (108 bytes).
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: "/tmp",
    prefix: yield* Owner.prefix("iae-state"),
  });
  const local = `${directory}/.s.PGSQL.5432`;
  // A connection of its own: a forward over the shared one would outlive this scope.
  const forward = yield* ChildProcess.make(
    "ssh",
    [
      "-F",
      ssh.config,
      "-o",
      "ControlPath=none",
      "-o",
      "ExitOnForwardFailure=yes",
      "-N",
      "-L",
      `${local}:${socket}`,
      host,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
  );
  yield* fs.exists(local).pipe(
    Effect.filterOrFail(
      (there) => there,
      () => StateUnreachable.make({ host }),
    ),
    // No limit of its own: ssh ends when the host doesn't answer or refuses (`ConnectTimeout`, `ExitOnForwardFailure`).
    Effect.retry({ schedule: Schedule.spaced("100 millis") }),
    Effect.raceFirst(
      forward.exitCode.pipe(Effect.andThen(Effect.fail(StateUnreachable.make({ host })))),
    ),
  );
  // Plain: SSH encrypts it, and the server knows the user by its login there.
  return Redacted.make(
    `postgres:///${database}?user=root&sslmode=disable&host=${encodeURIComponent(directory)}`,
  );
});
