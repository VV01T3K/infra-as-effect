// Runs a test file with only its inputs (./Inputs.ts) in view: an input nobody tracks is missing, not silently read.
// It also keeps the tests away from what they have no business with: the home directory (SSH keys, logins, Docker's
// credentials), the SSH agent, the environment, and the names this computer's search domain adds (the lab's).
import * as os from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- path arithmetic in pure functions, which have no services.
import * as path from "node:path";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import type { Files } from "./Inputs.ts";
import type { Lane } from "./Lanes.ts";
import * as Slots from "./Slots.ts";

const { cache } = Slots;

/** What tests write of `cache`: when an image was last used, and the locks on building one (src/lib/DockerImage.ts). */
const shared = [path.join(cache, "image-use"), path.join(cache, "locks")];

const resolver = path.join(cache, "resolv.conf");

/** Makes what the sandboxes bind. */
export const prepare = Effect.fn("Sandbox.prepare")(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.forEach(shared, (directory) => fs.makeDirectory(directory, { recursive: true }), {
    concurrency: 1,
  });
  const settings = yield* fs.readFileString("/etc/resolv.conf");
  const servers = Arr.filter(Str.split(settings, "\n"), Str.startsWith("nameserver"));
  yield* fs.writeFileString(resolver, `${Arr.join(servers, "\n")}\nsearch .\n`);
});

const readOnly = (file: string) => ["--ro-bind", file, file];
const writable = (file: string) => ["--bind", file, file];

/** The arguments of `bwrap` that run `command` in the checkout at `root` with only `files` of it in view. */
export const args = ({
  root,
  copy,
  files,
  replaced,
  lane: { id, state, temporary },
  environment,
  command,
}: {
  readonly root: string;
  /** Where the content of `files` is: the checkout as it was when they were hashed. */
  readonly copy: string;
  /** Files of the checkout shown with another file's content. */
  readonly replaced: Readonly<Record<string, string>>;
  readonly lane: Lane;
  readonly files: Files;
  readonly environment: Readonly<Record<string, string>>;
  readonly command: ReadonlyArray<string>;
}): ReadonlyArray<string> => {
  const bun = path.dirname(process.execPath);
  const variables = {
    HOME: os.homedir(),
    // Alchemy names a test's own stacks after the user: so they carry the lane's id, too.
    USER: `lane${id}`,
    PATH: `${bun}:/usr/local/bin:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    TZ: "UTC",
    TMPDIR: temporary,
    IAE_LANE: id,
    IAE_LANE_STATE: state,
    ALCHEMY_TELEMETRY_DISABLED: "1",
    // Bun then refuses `test.only`, whose report doesn't show that other tests were left out.
    CI: "1",
    ...environment,
  };
  return Arr.flatten([
    ["--unshare-user", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session"],
    // What a test starts in the background ends with it.
    ["--unshare-pid"],
    [...readOnly("/"), "--dev-bind", "/dev", "/dev", "--proc", "/proc"],
    ["--tmpfs", "/run", ...writable("/run/docker.sock")],
    ["--ro-bind", resolver, "/run/systemd/resolve/stub-resolv.conf"],
    ["--tmpfs", "/home", "--tmpfs", "/root", "--tmpfs", os.homedir(), "--tmpfs", "/tmp"],
    ["--tmpfs", root, ...writable(temporary)],
    readOnly(path.dirname(bun)),
    ...Arr.map(shared, writable),
    ...Arr.map(Record.keys(files), (file) => [
      "--ro-bind",
      replaced[file] ?? path.join(copy, file),
      path.join(root, file),
    ]),
    readOnly(path.join(root, "node_modules")),
    writable(state),
    ["--bind", state, path.join(root, ".alchemy")],
    ["--chdir", root, "--clearenv"],
    ...Arr.map(Record.toEntries(variables), ([name, value]) => ["--setenv", name, value]),
    ["--", ...command],
  ]);
};
