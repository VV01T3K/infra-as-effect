import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import {
  quote,
  RemoteCommandError,
  type SshClient,
  type SshConnectionError,
} from "../../lib/Ssh/SshClient.ts";
import { PackageNotFound, UnexpectedOutput, UnsupportedHost } from "./Errors.ts";

export interface PackageManager {
  readonly name: "apk" | "apt";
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

/** Exit code of the install script when no repository has the package; apt-get's own failures exit 100. */
const notFound = 120;
/** Exit code of the check script when the package is not installed on its own. */
const notInstalled = 10;

const apk = (ssh: SshClient["Service"], host: string): PackageManager => ({
  name: "apk",
  isInstalled: Effect.fnUntraced(function* (name: string) {
    // /etc/apk/world lists what was asked for. Exit 10 is "not installed": awk's 1 or 2 and apk's other codes are
    // read failures, not absence.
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

/**
 * Runs `script` holding a lock of this provider: apt-get fails at once while another holds apt's, and a deploy
 * installs several packages at the same time.
 */
const aptLocked = (script: string) => `flock /run/infra-as-effect-apt.lock sh -c ${quote(script)}`;

/** apt-get without questions; a configuration file changed on the host stays as it is. */
const aptGet =
  "DEBIAN_FRONTEND=noninteractive apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";

/**
 * apt installs without recommended packages: what a host needs is named. Removing marks the package as a dependency
 * and removes it only when nothing installed needs it; its own dependencies stay until the host's `apt autoremove`.
 */
const apt = (ssh: SshClient["Service"], host: string): PackageManager => ({
  name: "apt",
  isInstalled: Effect.fnUntraced(function* (name: string) {
    // Installed ("ii") and marked as installed by hand, not as a dependency. dpkg-query's 1 is "unknown package".
    const script = Arr.join(
      [
        `s=$(dpkg-query -W -f='\${db:Status-Abbrev}' ${quote(name)} 2>/dev/null) || { [ $? -eq 1 ] && exit ${notInstalled}; exit 2; }`,
        `[ "$s" = "ii " ] || exit ${notInstalled}`,
        `m=$(apt-mark showmanual ${quote(name)}) || exit`,
        `[ "$m" = ${quote(name)} ] || exit ${notInstalled}`,
      ],
      "\n",
    );
    const output = yield* ssh.exec(host, script);
    if (output.exitCode === 0) return true;
    if (output.exitCode === notInstalled) return false;
    return yield* UnexpectedOutput.make({ host, command: script, output: output.stderr });
  }),
  install: Effect.fnUntraced(function* (name: string) {
    // Installed as another package's dependency: marked as installed on its own, nothing fetched. Otherwise a source
    // added since the last update (a Host.File in sources.list.d) needs its lists first.
    const script = Arr.join(
      [
        `[ "$(dpkg-query -W -f='\${db:Status-Abbrev}' ${quote(name)} 2>/dev/null)" != "ii " ] || exec apt-mark manual ${quote(name)} >/dev/null`,
        "apt-get -qq update || exit",
        `apt-cache policy ${quote(name)} | grep -q 'Candidate: [^(]' || exit ${notFound}`,
        `${aptGet} --no-install-recommends install ${quote(name)}`,
      ],
      "\n",
    );
    const output = yield* ssh.exec(host, aptLocked(script));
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
  remove: (name) =>
    ssh
      .run(
        host,
        aptLocked(
          Arr.join(
            [
              `plan=$(apt-get -s remove ${quote(name)}) || exit`,
              // Removing it alone, or not at all: another package that needs it would go with it. Kept, it is marked
              // installed as a dependency, so it goes once nothing needs it.
              `[ "$(printf '%s\\n' "$plan" | grep -c '^Remv ')" = 1 ] || exec apt-mark auto ${quote(name)} >/dev/null`,
              `${aptGet} remove ${quote(name)}`,
            ],
            "\n",
          ),
        ),
      )
      .pipe(Effect.asVoid),
});

/** The package manager `host` uses. */
export const detect = Effect.fnUntraced(function* (ssh: SshClient["Service"], host: string) {
  const script =
    "if command -v apk >/dev/null; then echo apk; elif command -v apt-get >/dev/null; then echo apt; fi";
  const output = yield* ssh.exec(host, script);
  if (output.exitCode === 0 && output.stdout === "apk\n") return apk(ssh, host);
  if (output.exitCode === 0 && output.stdout === "apt\n") return apt(ssh, host);
  return yield* UnsupportedHost.make({
    host,
    message: `${host} has no package manager this provider drives (apk, apt)`,
  });
});
