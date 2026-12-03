// Samba (infra-as-script's services/samba): SMB file shares from a guest, out of a dataset of its Proxmox machine
// that the guest bind-mounts (the NAS guest and `tank/files`). SMB 3 only, encrypted when the client can, no
// NetBIOS, no guests, port 445 only; one user per share, whose password comes from OpenBao.
//
// The share folders are made on the machine, owned by the guest's user through the guest's ID mapping (an
// unprivileged guest's uid 1000 is the machine's 101000): code sets it, where infra-as-script stopped and asked for a
// `chown` by hand (quirk 24). The bind mount itself is the guest's (the Proxmox provider's mount points).
import { adopt } from "alchemy/AdoptPolicy";
import * as Namespace from "alchemy/Namespace";
import * as Output from "alchemy/Output";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Order from "effect/Order";
import * as Record from "effect/Record";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Host from "../Host/index.ts";
import { quote } from "../Ssh/SshClient.ts";
import * as Data from "./Data.ts";
import { addUser, deleteUser } from "./Restic.ts";
import type { Target, Value } from "./Target.ts";

export interface SambaUser {
  /** Its uid and gid in the guest, from 1000; also, plus `idOffset`, the owner of its folders on the machine. */
  readonly uid: number;
  /** From OpenBao (`kv/services/samba`). */
  readonly password: Value<Redacted.Redacted>;
}

export interface Share<User extends string> {
  /** Its folder in the dataset, one name. */
  readonly folder: string;
  /** The one user who may use it: a key of `users`. */
  readonly user: User;
}

export interface SambaProps<User extends string, ShareName extends string> {
  /** The guest that runs Samba. */
  readonly guest: Target;
  /** The machine whose dataset the guest bind-mounts, as SSH names it: where the share folders are made. */
  readonly node: string;
  /**
   * What the guest's ID mapping adds to an id: 100000 for Proxmox's unprivileged guests, 0 for privileged ones.
   */
  readonly idOffset: number;
  /** The dataset: its path on the machine, and where the guest mounts it. */
  readonly dataset: { readonly node: string; readonly guest: string };
  readonly users: { readonly [U in User]: SambaUser };
  /** By share name; each names a user of `users`. */
  readonly shares: { readonly [S in ShareName]: Share<NoInfer<User>> };
  /** The share folders' data: its backup, or why it needs none (rule 7). */
  readonly backup: Data.Backup;
}

/** A value that can't work: fails the plan before anything is written. */
export class InvalidSamba extends Schema.TaggedError<
  InvalidSamba,
  { readonly brand: unique symbol }
>()("InvalidSamba", {
  problem: Schema.String,
}) {
  override get message(): string {
    return `samba: ${this.problem}`;
  }
}

const validName = /^[a-z][a-z0-9_-]{0,31}$/;

/** `smb.conf`, from infra-as-script's services/samba. */
const renderConfig = (
  guestPath: string,
  shares: ReadonlyArray<readonly [string, Share<string>]>,
) => `# Managed by infra-as-effect (src/Components/Samba.ts).
[global]
  server role = standalone server
  workgroup = WORKGROUP
  server min protocol = SMB3
  smb encrypt = desired
  disable netbios = yes
  smb ports = 445
  map to guest = never
  load printers = no
  printing = bsd
  printcap name = /dev/null
  disable spoolss = yes
  log level = 1
${Arr.join(
  Arr.map(
    shares,
    ([name, share]) => `
[${name}]
  path = ${guestPath}/${share.folder}
  valid users = ${share.user}
  force user = ${share.user}
  force group = ${share.user}
  read only = no
  create mask = 0664
  directory mask = 0775
`,
  ),
  "",
)}`;

/**
 * Samba in `guest`, serving `shares` out of the dataset `node` holds and the guest bind-mounts. Makes each share's
 * folder on `node` (owned by its user through the ID mapping; kept when removed, as data: see Data.ts), the users in the guest
 * with their Samba passwords, and runs smbd alone.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- declared like a resource: (id, props) only.
export const Samba = <const User extends string, const ShareName extends string>(
  id: string,
  props: SambaProps<User, ShareName>,
) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { guest, node, dataset, idOffset } = props;
      const byName = Order.mapInput(Order.String, ([name]: readonly [string, unknown]) => name);
      const users = Arr.sort(Record.toEntries(props.users), byName);
      const shares = Arr.sort(Record.toEntries(props.shares), byName);
      const problems = [
        ...Arr.flatMap(users, ([name, user]) => [
          ...(validName.test(name) ? [] : [`user "${name}" is not a user name`]),
          ...(Number.isInteger(user.uid) && user.uid >= 1000 && user.uid < 65_534
            ? []
            : [`user "${name}": uid ${user.uid} is not from 1000 to 65533`]),
        ]),
        ...Arr.flatMap(shares, ([name, share]) => [
          ...(validName.test(name) ? [] : [`share "${name}" is not a share name`]),
          ...(validName.test(share.folder)
            ? []
            : [`share "${name}": "${share.folder}" is not a folder name`]),
        ]),
        ...(Arr.dedupe(Arr.map(users, ([, user]) => user.uid)).length === users.length
          ? []
          : ["two users have the same uid"]),
        ...(idOffset === 0 || idOffset === 100_000
          ? []
          : [`idOffset ${idOffset} is not 0 or 100000`]),
      ];
      if (Arr.isArrayNonEmpty(problems)) {
        return yield* InvalidSamba.make({ problem: Arr.join(problems, "; ") });
      }
      const uids: ReadonlyMap<string, number> = new Map(
        Arr.map(users, ([name, user]) => [name, user.uid] as const),
      );
      const uidOf = (user: string) => uids.get(user) ?? 0;

      // On the machine: each share's folder, its user's through the guest's ID mapping.
      const folders = yield* Effect.forEach(
        shares,
        ([name, share]) =>
          Data.directory(`share-${name}`, {
            host: node,
            path: `${dataset.node}/${share.folder}`,
            uid: idOffset + uidOf(share.user),
            gid: idOffset + uidOf(share.user),
            mode: "0770",
            backup: props.backup,
          }),
        { concurrency: 1 },
      );

      // In the guest.
      const pkg = yield* Host.Package("package", { host: guest.host, name: "samba" });
      const accounts = yield* Effect.forEach(
        users,
        ([name, user]) =>
          Host.Command(`user-${name}`, {
            host: pkg.host,
            run: addUser({ name, home: "/var/empty", uid: user.uid }),
            check: `[ "$(id -u ${name} 2>/dev/null)" = ${user.uid} ] && [ "$(id -g ${name})" = ${user.uid} ]`,
            undo: deleteUser(name),
          }),
        { concurrency: 1 },
      );
      // The package's files: taken over.
      const daemons = yield* Host.File("daemons", {
        host: pkg.host,
        path: "/etc/conf.d/samba",
        content: `# Managed by infra-as-effect (src/Components/Samba.ts): smbd alone, no NetBIOS name service.\ndaemon_list="smbd"\n`,
      }).pipe(adopt(true));
      const config = yield* Host.File("config", {
        host: pkg.host,
        path: "/etc/samba/smb.conf",
        content: renderConfig(dataset.guest, shares),
      }).pipe(adopt(true));

      // Samba keeps its own password list. The password sits next to it (where its hashes already are, root's), and
      // a mark records which written password it set, so a deploy sets one only when it was written anew.
      const passwords = yield* Effect.forEach(
        users,
        ([name, user], index) =>
          Effect.gen(function* () {
            const file = `/var/lib/samba/private/infra-as-effect-${name}`;
            const written = yield* Host.File(`password-${name}`, {
              host: pkg.host,
              path: file,
              content: user.password,
              mode: "0600",
            });
            const mark = quote(`${file}.set`);
            return yield* Host.Command(`smbpasswd-${name}`, {
              host: Output.map(
                Output.all(written.host, Output.asOutput(accounts[index]?.host)),
                () => guest.host,
              ),
              run: Output.interpolate`p=$(cat ${quote(file)}) && printf '%s\\n%s\\n' "$p" "$p" | smbpasswd -s -a ${name} >/dev/null && echo ${written.revision} > ${mark}`,
              check: Output.interpolate`{ [ "$(cat ${mark})" = ${written.revision} ] && pdbedit -u ${name}; } >/dev/null 2>&1 || exit 1`,
              undo: `pdbedit -x ${name} >/dev/null 2>&1; rm -f ${mark}`,
            });
          }),
        { concurrency: 1 },
      );

      const service = yield* Host.Service("service", {
        host: Output.map(
          Output.all(...Arr.map(passwords, (set) => set.host), daemons.host, config.host),
          () => guest.host,
        ),
        name: "samba",
        restartOn: [daemons.revision, config.revision],
      });
      return { service, folders };
    }),
  );
