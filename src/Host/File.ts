// Host.File: a regular file on a host, with its content, mode and owner, written over SSH.
import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Str from "effect/String";
import { quote, SshClient } from "../Ssh/SshClient.ts";
import {
  InvalidHostProps,
  NotARegularFile,
  ParentDirectoryMissing,
  UnexpectedOutput,
  UnknownOwner,
} from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface FileProps {
  /** SSH destination: the host's name or address, as its `@cert-authority` line names it. */
  host: string;
  /** Absolute path. Its directory must exist. Changing it, or `host`, replaces the file. */
  path: string;
  /**
   * The whole content, as UTF-8 text. A `Redacted` one (a password, a private key) is sealed in state like every
   * secret and never shown in a plan; its SHA-256 is an attribute like any file's, so give it a random secret, not
   * one a person chose.
   */
  content: string | Redacted.Redacted;
  /**
   * Permission bits in octal.
   * @default "0644"
   */
  mode?: string;
  /**
   * User name, not a number: the deploy compares it with the name the host reports.
   * @default "root"
   */
  owner?: string;
  /**
   * Group name, not a number.
   * @default "root"
   */
  group?: string;
}

/** The file as it is on the host. */
interface OnDisk {
  host: string;
  path: string;
  /** SHA-256 of the content, in hex. */
  sha256: string;
  /** Permission bits in octal, four digits. */
  mode: string;
  owner: string;
  group: string;
}

export interface FileAttributes extends OnDisk {
  /**
   * Changes each time a deploy writes the file: its content, mode or owner changed in the props, or someone
   * changed them on the host and the deploy put them back. It stays the same while the deploy writes nothing.
   * Pass it to `Host.Service`'s `restartOn`.
   */
  revision: string;
}

/**
 * A regular file on a host. Each deploy reads the file on the host and rewrites what differs: the content
 * (written to a temporary file in the same directory, then moved into place), or only the mode and owner.
 * Removing the resource deletes the file.
 *
 * A file that exists before its first deploy, such as a package's default configuration, belongs to someone
 * else: the deploy fails unless the resource is adopted (`adopt(true)` or `--adopt`), and then the file is
 * deleted when the resource is removed, like a file it created.
 *
 * @example
 * ```typescript
 * const motd = yield* Host.File("motd", {
 *   host: "web-1",
 *   path: "/etc/motd",
 *   content: "Managed by infra-as-effect\n",
 * }).pipe(adopt(true));
 * ```
 */
export interface File extends Resource<"Host.File", FileProps, FileAttributes, never, Providers> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const File = Resource<File>("Host.File");

const resourceType = "Host.File";

/** Exit codes of the scripts below, for the failures they report. */
const exit = { parentMissing: 3, unknownOwner: 4, notRegular: 5 } as const;

const sha256 = (content: string) => new Bun.CryptoHasher("sha256").update(content).digest("hex");

/** The content as text, secret or not. */
const text = (content: FileProps["content"]) =>
  Redacted.isRedacted(content) ? Redacted.value(content) : content;

/** Four octal digits, as `stat -c %a` prints them once padded. */
const normalizeMode = (mode: string) => Str.padStart(Str.replace(/^0+(?=\d)/, "")(mode), 4, "0");

/** A user or group name as `stat -c %U` prints it: not a number, not empty. */
const validName = /^(?!\d+$)[A-Za-z0-9_][A-Za-z0-9._-]*\$?$/;

/** The file `props` describe, or the prop that cannot be applied. */
const desired = (props: FileProps) =>
  Effect.gen(function* () {
    if (!Str.startsWith("/")(props.path)) {
      return yield* InvalidHostProps.make({
        resourceType,
        prop: "path",
        message: `${props.path} is not an absolute path`,
      });
    }
    if (Str.endsWith("/")(props.path)) {
      return yield* InvalidHostProps.make({
        resourceType,
        prop: "path",
        message: `${props.path} names a directory, not a file`,
      });
    }
    // The host reports names: a number, or nothing, would never compare equal and every plan would change it.
    for (const prop of ["owner", "group"] as const) {
      const name = props[prop];
      if (name !== undefined && !validName.test(name)) {
        return yield* InvalidHostProps.make({
          resourceType,
          prop,
          message: `"${name}" is not a user or group name`,
        });
      }
    }
    const mode = props.mode ?? "0644";
    if (!/^[0-7]{3,4}$/.test(mode)) {
      return yield* InvalidHostProps.make({
        resourceType,
        prop: "mode",
        message: `${mode} is not three or four octal digits`,
      });
    }
    const onDisk: OnDisk = {
      host: props.host,
      path: props.path,
      sha256: sha256(text(props.content)),
      mode: normalizeMode(mode),
      owner: props.owner ?? "root",
      group: props.group ?? "root",
    };
    return onDisk;
  });

const sameMetadata = (a: OnDisk, b: OnDisk) =>
  a.mode === b.mode && a.owner === b.owner && a.group === b.group;

const sameFile = (a: OnDisk, b: OnDisk) => a.sha256 === b.sha256 && sameMetadata(a, b);

/** A value no earlier write of any file produced. */
const newRevision = Effect.sync(() => Bun.randomUUIDv7());

const ownership = (want: OnDisk) => quote(`${want.owner}:${want.group}`);

const statPattern = /^([0-7]+) (\S+) (\S+)\n([0-9a-f]{64}) /;

export const FileProvider = Provider.effect(
  File,
  Effect.gen(function* () {
    const ssh = yield* SshClient;

    /** The file as it is on the host, or `undefined` if there is none. */
    const observe = Effect.fnUntraced(function* (host: string, path: string) {
      const script = Arr.join(
        [
          `p=${quote(path)}`,
          `if [ -L "$p" ] || { [ -e "$p" ] && [ ! -f "$p" ]; }; then exit ${exit.notRegular}; fi`,
          // `-e` is false too for a path that cannot be looked up: only "No such file or directory" is absent.
          `if [ ! -e "$p" ]; then e=$(LC_ALL=C stat -- "$p" 2>&1 >/dev/null) || case $e in *"No such file or directory") exit 0 ;; *) echo "$e" >&2; exit 1 ;; esac; fi`,
          `stat -c '%a %U %G' "$p" && sha256sum < "$p"`,
        ],
        "\n",
      );
      const output = yield* ssh.exec(host, script);
      if (output.exitCode === exit.notRegular) {
        return yield* NotARegularFile.make({ host, path });
      }
      if (output.exitCode !== 0) {
        return yield* UnexpectedOutput.make({ host, command: script, output: output.stderr });
      }
      if (output.stdout === "") return undefined;
      const match = statPattern.exec(output.stdout);
      if (match === null) {
        return yield* UnexpectedOutput.make({ host, command: script, output: output.stdout });
      }
      const [, mode = "", owner = "", group = "", hash = ""] = match;
      const onDisk: OnDisk = {
        host,
        path,
        sha256: hash,
        mode: normalizeMode(mode),
        owner,
        group,
      };
      return onDisk;
    });

    /** Runs a script that writes the file, turning its exit codes into the failures they stand for. */
    const write = Effect.fnUntraced(function* (want: OnDisk, script: string, stdin?: string) {
      const output = yield* ssh.exec(want.host, script, stdin === undefined ? {} : { stdin });
      if (output.exitCode === 0) return output;
      if (output.exitCode === exit.parentMissing) {
        return yield* ParentDirectoryMissing.make({ host: want.host, path: want.path });
      }
      if (output.exitCode === exit.unknownOwner) {
        return yield* UnknownOwner.make({
          host: want.host,
          path: want.path,
          owner: want.owner,
          group: want.group,
        });
      }
      return yield* UnexpectedOutput.make({
        host: want.host,
        command: script,
        output: output.stderr,
      });
    });

    /** Writes content, mode and owner: into a temporary file beside the target, then moved over it. */
    const writeAll = (want: OnDisk, content: string) =>
      write(
        want,
        Arr.join(
          [
            `p=${quote(want.path)}`,
            `d=$(dirname "$p")`,
            `[ -d "$d" ] || exit ${exit.parentMissing}`,
            `t=$(mktemp "$d/.infra-as-effect.XXXXXX") || exit 1`,
            `chown ${ownership(want)} "$t" || { rm -f "$t"; exit ${exit.unknownOwner}; }`,
            `{ chmod ${want.mode} "$t" && cat > "$t" && mv -f "$t" "$p"; } || { rm -f "$t"; exit 1; }`,
          ],
          "\n",
        ),
        content,
      );

    const writeMetadata = (want: OnDisk) =>
      write(
        want,
        Arr.join(
          [
            `p=${quote(want.path)}`,
            `chown ${ownership(want)} "$p" || exit ${exit.unknownOwner}`,
            `chmod ${want.mode} "$p"`,
          ],
          "\n",
        ),
      );

    return File.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["host", "path"],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const identity = output ?? olds;
        const live = yield* observe(identity.host, identity.path);
        if (live === undefined) return undefined;
        const ours =
          output !== undefined ||
          (previous !== undefined && previous.host === live.host && previous.path === live.path);
        const attributes: FileAttributes = {
          ...live,
          revision: output?.revision ?? (yield* newRevision),
        };
        return ours ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desired(news);
        const identity = output ?? olds;
        if (identity.host !== want.host || identity.path !== want.path) {
          return { action: "replace" } as const;
        }
        const live = yield* observe(want.host, want.path);
        if (live === undefined || !sameFile(live, want) || havePropsChanged(olds, news)) {
          return { action: "update", stables: ["host", "path"] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news, output }) {
        const want = yield* desired(news);
        const live = yield* observe(want.host, want.path);
        if (live === undefined || live.sha256 !== want.sha256) {
          yield* writeAll(want, text(news.content));
        } else if (!sameMetadata(live, want)) {
          yield* writeMetadata(want);
        } else if (output !== undefined) {
          const attributes: FileAttributes = { ...want, revision: output.revision };
          return attributes;
        }
        const attributes: FileAttributes = { ...want, revision: yield* newRevision };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        const live = yield* observe(output.host, output.path);
        if (live === undefined) return;
        yield* ssh.run(output.host, `rm -f ${quote(output.path)}`);
      }),
    });
  }),
);
