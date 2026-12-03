// The package managers Host.Package drives, one implementation each: apk (Alpine) now, apt (Debian) to follow.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import {
  quote,
  RemoteCommandError,
  type SshClient,
  type SshConnectionError,
} from "../Ssh/SshClient.ts";
import { PackageNotFound, UnexpectedOutput, UnsupportedHost } from "./Errors.ts";

export interface PackageManager {
  readonly name: "apk";
  /** Whether `name` was installed on its own, not only as another package's dependency. */
  readonly isInstalled: (
    name: string,
  ) => Effect.Effect<boolean, SshConnectionError | UnexpectedOutput>;
  readonly install: (
    name: string,
  ) => Effect.Effect<void, SshConnectionError | RemoteCommandError | PackageNotFound>;
  /** Removes `name`, and its dependencies that nothing else needs. Another package's dependency stays installed. */
  readonly remove: (name: string) => Effect.Effect<void, SshConnectionError | RemoteCommandError>;
}

/** Exit code of the install script when no repository has the package. */
const notFound = 100;
/** Exit code of the check script when the package is not installed on its own. */
const notInstalled = 10;

const apk = (ssh: SshClient["Service"], host: string): PackageManager => ({
  name: "apk",
  isInstalled: Effect.fnUntraced(function* (name: string) {
    // /etc/apk/world lists what was asked for, one per line, possibly with a version or repository constraint. Exit
    // 10 says "not installed": awk exits 1 or 2 when it cannot read the file, and `apk info -e` exits 1 for a
    // missing package and another code when it cannot read its database.
    const script = Arr.join(
      [
        `awk -v n=${quote(name)} '{ sub(/[<>=~@].*/, "") } $0 == n { found = 1 } END { exit found ? 0 : ${notInstalled} }' /etc/apk/world || exit`,
        `apk info -e ${quote(name)} >/dev/null || { s=$?; [ $s -eq 1 ] && exit ${notInstalled}; exit $s; }`,
      ],
      "\n",
    );
    const output = yield* ssh.exec(host, script);
    if (output.exitCode === 0) return true;
    if (output.exitCode === notInstalled) return false;
    return yield* UnexpectedOutput.make({ host, command: script, output: output.stderr });
  }),
  install: Effect.fnUntraced(function* (name: string) {
    const script = `[ -n "$(apk policy ${quote(name)})" ] || exit ${notFound}\napk add ${quote(name)}`;
    const output = yield* ssh.exec(host, script);
    if (output.exitCode === 0) return output;
    if (output.exitCode === notFound) {
      return yield* PackageNotFound.make({ host, packageName: name });
    }
    return yield* RemoteCommandError.make({
      host,
      command: script,
      exitCode: output.exitCode,
      stderr: output.stderr,
    });
  }),
  remove: (name) => ssh.run(host, `apk del ${quote(name)}`).pipe(Effect.asVoid),
});

/** The package manager `host` uses. */
export const detect = Effect.fnUntraced(function* (ssh: SshClient["Service"], host: string) {
  const script = "command -v apk >/dev/null && echo apk";
  const output = yield* ssh.exec(host, script);
  if (output.exitCode === 0 && output.stdout === "apk\n") return apk(ssh, host);
  return yield* UnsupportedHost.make({
    host,
    message: `${host} has no package manager this provider drives (apk)`,
  });
});
