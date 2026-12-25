/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Backups and Samba on two dev guests: the first stands in for torus (`/tank`, the repository, Samba on a bind
// mount ID-mapped as for an unprivileged guest), the second runs an app backed up there over SFTP.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Namespace from "alchemy/Namespace";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Backups from "../../src/Backups/index.ts";
import * as Process from "../../src/lib/Process.ts";
import { CertificateAuthority } from "../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, SshClient } from "../../src/lib/Ssh/SshClient.ts";
import * as DockerSsh from "../../src/providers/Docker/index.ts";
import * as Host from "../../src/providers/Host/index.ts";
import * as OpenBao from "../../src/providers/OpenBao/index.ts";
import { pinnedImage, type Target } from "../../src/Target.ts";
import * as Dev from "../fixtures/DevGuests.ts";
import { alpineImage, docker, smbclientImage } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";
import * as OpenBaoStage from "../fixtures/OpenBaoServer.ts";
import { leaks } from "../fixtures/Secrets.ts";
import { changes } from "../fixtures/Stack.ts";

const { Data, Restic } = Backups;

const alpine = alpineImage;

/** Where the app's backup failures go, on its guest. */
const alertLog = "/tmp/infra-backup-alerts";
const sambaUid = 1000;

const harness = Dev.harness();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(DockerSsh.providers(), Host.providers(), Backups.providers()).pipe(
    Layer.provide(harness.layer),
    Layer.orDie,
  ),
});

/** The day of the backups retention is tried on: long past, so that no run crosses its midnight. */
const pastDay = "2026-01-05";

/** A host key in OpenSSH's format, without its comment. */
const keyOf = (line: string) => Arr.join(Arr.take(Str.split(Str.trim(line), " "), 2), " ");

/** A secret made for this run only. */
const random = () => Redacted.make(Bun.randomUUIDv7() + SecureRandom.uuidV4Unsafe());

const Secret = Schema.Struct({ data: Schema.Record(Schema.String, Schema.String) });

const fixture = beforeAll(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const http = yield* HttpClient.HttpClient;
    const { ca, stage, options, directory } = yield* harness.start({ name: "backups", guests: 2 });
    const storage = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const app = yield* Effect.fromOption(Arr.get(stage.guests, 1));
    // A login the guests' CA signed for the repository's account: what its keys alone must keep out.
    const resticIdentity = yield* makeIdentity({ principals: ["restic"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );

    // The storage machine: the pool's backups dataset, and the files dataset in the NAS guest, ID-mapped as for an
    // unprivileged guest. Its own host key, which writers pin, and another that is not its.
    yield* Dev.inGuest(storage, "mkdir /tank/backups /tank/files");
    yield* Dev.bindMount(storage, {
      source: "/tank/files",
      target: "/srv/files",
      idOffset: 100_000,
    });
    const hostKeyLine = yield* Dev.inGuest(storage, "cat /etc/ssh/ssh_host_ed25519_key.pub");
    const hostKey = keyOf(hostKeyLine);
    const other = path.join(directory, "other");
    yield* Process.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", other]);
    const otherLine = yield* fs.readFileString(`${other}.pub`);
    const wrongHostKey = keyOf(otherLine);

    // The secrets, in OpenBao; the stack reads them with a token that may read only them.
    const bao = yield* OpenBaoStage.make({
      name: "backups",
      secrets: {
        "services/backups": { restic_password: random() },
        "services/samba": { samba_wojtek_password: random() },
      },
    });
    const reader = yield* OpenBao.OpenBaoClient.make.pipe(
      Effect.provideService(
        OpenBao.Credentials,
        Effect.succeed({ address: bao.address, token: bao.readerToken }),
      ),
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const read = (secret: string, key: string) =>
      reader.read(`kv/data/${secret}`, `reading ${secret}`, Secret).pipe(
        Effect.flatMap((found) => Effect.fromNullishOr(found?.data[key])),
        Effect.map(Redacted.make),
      );
    const resticPassword = yield* read("services/backups", "restic_password");
    const sambaPassword = yield* read("services/samba", "samba_wojtek_password");

    const smbclient = yield* smbclientImage;
    const ssh = yield* SshClient.make(options);
    return {
      directory,
      stage,
      storage,
      app,
      hostKey,
      wrongHostKey,
      resticPassword,
      sambaPassword,
      smbclient,
      ssh,
      resticIdentity,
    };
  }),
);

/** The job a declaration made: these declare backups, never exemptions. */
const jobOf = (declared: Backups.Data.Declared) =>
  declared.kind === "job" ? Effect.succeed(declared) : Effect.die("expected a backup job");

interface Lab {
  readonly storage: Dev.Guest;
  readonly app: Dev.Guest;
  readonly hostKey: string;
  readonly resticPassword: Redacted.Redacted;
  /** The second writer's password. @default resticPassword */
  readonly storagePassword?: Redacted.Redacted;
  readonly sambaPassword: Redacted.Redacted;
}

/**
 * A component with data, for the test: a container with a volume, whose notes a dump copies out of the running
 * container, and a host directory backed up as it is.
 */
const notesApp = (
  id: string,
  props: { readonly target: Target; readonly backups: Backups.Restic.Client },
) =>
  Namespace.push(
    id,
    Effect.gen(function* () {
      const { target } = props;
      // A name of its own: the dump finds the running container by it.
      const container = "notes-app";
      const notes = yield* Data.volume("notes", {
        target,
        backup: Data.backedUp({
          client: props.backups,
          dump: `docker exec ${container} cat /data/notes.txt > "$DUMP/notes.txt"`,
        }),
      });
      const files = yield* Data.directory("files", {
        host: target.host,
        path: "/srv/notes-files",
        backup: Data.backedUp({ client: props.backups }),
      });
      const image = yield* pinnedImage("image", alpine, target);
      yield* Docker.Container("container", {
        context: target.context,
        name: container,
        image,
        command: ["sleep", "infinity"],
        volumes: [{ hostPath: notes.volume.name, containerPath: "/data" }],
        init: true,
        dnsSearch: ["."],
        start: true,
      });
      return { notes: yield* jobOf(notes.backup), files: yield* jobOf(files.backup) };
    }),
  );

/**
 * The lab of this test: the repository, a second writer and Samba on the storage guest, the app and its backups on
 * the other. Its data goes with the stack (`destroy`); real data stays (rule 7).
 */
const lab = (props: Lab) =>
  Effect.gen(function* () {
    const storageEngine = yield* Docker.Context("storage-engine", {
      docker: `host=ssh://root@${props.storage.address}`,
    });
    const appEngine = yield* Docker.Context("app-engine", {
      docker: `host=ssh://root@${props.app.address}`,
    });
    const storage: Target = { host: props.storage.address, context: storageEngine };
    const app: Target = { host: props.app.address, context: appEngine };

    const key = yield* Restic.WriterKey("app-backup-key");
    const storageKey = yield* Restic.WriterKey("storage-backup-key");
    const repository = yield* Restic.Repository("repository", {
      host: props.storage.address,
      hostKey: props.hostKey,
      writers: { app: key.publicKey, storage: storageKey.publicKey },
      backup: Data.exempt("the backups themselves; off-site copies come in a later step"),
    });
    const backups = yield* Restic.Client("backups", {
      target: app,
      repository,
      key,
      password: props.resticPassword,
      alert: { command: `printf '%s\\n' "$1" >> ${alertLog}` },
    });
    // A second writer opens the repository the first made, after it.
    yield* Restic.Client("storage-backups", {
      target: storage,
      repository: backups.repository,
      key: storageKey,
      password: props.storagePassword ?? props.resticPassword,
    });
    const notes = yield* notesApp("notes", { target: app, backups });

    yield* Backups.Samba("samba", {
      guest: storage,
      node: props.storage.address,
      idOffset: 100_000,
      dataset: { node: "/tank/files", guest: "/srv/files" },
      users: {
        wojtek: { uid: sambaUid, password: props.sambaPassword },
        // Another user of the same server, with no share of its own.
        ada: { uid: sambaUid + 1, password: props.sambaPassword },
      },
      shares: { files: { folder: "wojtek", user: "wojtek" } },
      backup: Data.exempt(
        "on tank, the pool that holds the backups: a copy there protects nothing; ZFS snapshots cover mistakes",
      ),
    });
    return { notes: notes.notes, files: notes.files };
  }).pipe(Effect.provideService(RemovalPolicy.RemovalPolicy, "destroy"));

/** What a guest holds that the lab could leave behind. */
const leftovers = (guest: Dev.Guest) =>
  Effect.all(
    {
      containers: Dev.inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      volumes: Dev.inGuest(guest, "docker volume ls -q"),
      images: Dev.inGuest(guest, "docker images -a -q --no-trunc"),
      packages: Dev.inGuest(guest, "cat /etc/apk/world"),
      users: Dev.inGuest(guest, "cut -d: -f1 /etc/passwd /etc/group | sort"),
      files: Dev.inGuest(
        guest,
        "ls -A /etc/periodic/daily /etc/ssh/sshd_config.d /etc/samba /srv /tank /tank/backups /tank/files /var/tmp; ls /etc | grep -c infra || true",
      ),
      // Enabled at boot, and running.
      services: Dev.inGuest(
        guest,
        'rc-update show default | awk \'{print $1}\'; for s in /etc/init.d/*; do rc-service --quiet "${s##*/}" status >/dev/null 2>&1 && echo "running ${s##*/}"; done; true',
      ),
    },
    { concurrency: 1 },
  );

/** The files that hold `secret`, with their modes, of those a component writes. */
const filesWith = (guest: Dev.Guest, secret: Redacted.Redacted) =>
  Dev.inGuest(
    guest,
    "grep -rlF -f - /etc /opt /root /srv /tank /tmp /var/lib/samba /var/log /var/tmp | sort | xargs -r stat -c '%n %a'",
    `${Redacted.value(secret)}\n`,
  );

const sha256 = (guest: Dev.Guest, file: string) =>
  Dev.inGuest(guest, `sha256sum ${file} | cut -d' ' -f1`);

test.provider(
  "a component's data is backed up into restic over SFTP and restored from an older snapshot; a wrong host key is refused; Samba serves the files dataset with the guest's owner; nothing is left behind",
  (stack) =>
    Effect.gen(function* () {
      const {
        directory,
        storage,
        app,
        hostKey,
        wrongHostKey,
        resticPassword,
        sambaPassword,
        smbclient,
        ssh,
        stage,
        resticIdentity,
      } = yield* fixture;
      const props: Lab = { storage, app, hostKey, resticPassword, sambaPassword };
      yield* stack.destroy();
      const before = yield* Effect.all([leftovers(storage), leftovers(app)], { concurrency: 1 });

      // A writer that pins another host key reaches nothing: the deploy fails where the client makes the repository.
      const refused: unknown = yield* Effect.flip(
        stack.deploy(lab({ ...props, hostKey: wrongHostKey })),
      );
      // restic passes ssh's own messages on only some of the time (it exits before relaying them all); its own is
      // always there. The host key is the only thing that differs from the deploy below, which succeeds.
      expect(String(refused)).toContain("unable to open repository");

      // A second writer with another password opens nothing: the deploy fails where it opens the repository the first
      // made.
      const wrongPassword: unknown = yield* Effect.flip(
        stack.deploy(lab({ ...props, storagePassword: random() })),
      );
      expect(String(wrongPassword)).toContain("wrong password");

      // With the right key, the client makes the repository; every job is in crond's daily run, which runs.
      const deployed = yield* stack.deploy(lab(props));
      const notes: Backups.Restic.Deployed = deployed.notes;
      const files: Backups.Restic.Deployed = deployed.files;
      expect(notes.name).toBe("notes-notes");
      expect(files.name).toBe("notes-files");
      const scheduled = yield* Dev.inGuest(app, "run-parts --test /etc/periodic/daily");
      expect(Str.split(scheduled, "\n")).toEqual([
        "/etc/periodic/daily/infra-backup-notes-files",
        "/etc/periodic/daily/infra-backup-notes-notes",
      ]);
      yield* Dev.inGuest(app, "rc-service crond status");

      // The storage guest trusts its CA's certificates for any account; the repository's takes its writers' keys only.
      const certified = yield* SshClient.make({
        identity: resticIdentity,
        knownHosts: stage.knownHosts,
        user: "restic",
      }).pipe(
        Effect.flatMap((client) => client.run(storage.address, "true")),
        Effect.scoped,
        Effect.flip,
      );
      expect(String(certified)).toContain("Permission denied");

      // A writer's own key, with which a stolen one would be tried: files in the jail, no command, no forwarding.
      const writer = `${directory}/writer`;
      yield* docker(["cp", `${app.name}:/etc/infra-backup/ssh/.`, writer]);
      const asWriter = (program: string, args: ReadonlyArray<string>, stdin?: string) =>
        Process.exec(
          program,
          [
            "-F",
            "/dev/null",
            "-i",
            `${writer}/id_ed25519`,
            "-o",
            `UserKnownHostsFile=${writer}/known_hosts`,
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            ...args,
          ],
          stdin === undefined ? undefined : { stdin },
        );
      const account = `restic@${storage.address}`;
      const listed = yield* asWriter("sftp", ["-b", "-", account], "ls -1 /\n");
      expect(listed.stdout).toBe("sftp> ls -1 /\n/repository\n");
      const command = yield* asWriter("ssh", [account, "true"]);
      expect(command.stdout + command.stderr).toContain("sftp connections only");
      const forwarded = yield* asWriter("ssh", ["-W", "127.0.0.1:22", account]);
      expect(forwarded.stderr).toContain("administratively prohibited");
      // The key's own limits and sshd's each hold without the other.
      const keys = yield* Dev.inGuest(
        storage,
        "cut -d' ' -f1,2 /etc/ssh/infra-as-effect-restic.keys",
      );
      expect(keys).toBe("restrict ssh-ed25519\nrestrict ssh-ed25519");
      const limits = yield* Dev.inGuest(
        storage,
        "sshd -T -C user=restic,host=app,addr=192.0.2.1 | grep -E '^(chroot|force|allow(tcp|agent)|x11forwarding|permittty)' | sort",
      );
      expect(Str.split(limits, "\n")).toEqual([
        "allowagentforwarding no",
        "allowtcpforwarding no",
        "chrootdirectory /tank/backups/restic",
        "forcecommand internal-sftp",
        "permittty no",
        "x11forwarding no",
      ]);

      // The passwords: each in its own file on the guests, and nowhere else.
      const secrets = { restic: resticPassword, samba: sambaPassword };
      const leaked = yield* Effect.forEach(
        [storage, app],
        (guest) => leaks({ guest, stack, secrets }),
        { concurrency: 1 },
      );
      expect(leaked).toEqual([[], []]);
      const resticFiles = yield* filesWith(app, resticPassword);
      expect(resticFiles).toBe("/etc/infra-backup/password 600");
      const sambaFiles = yield* filesWith(storage, sambaPassword);
      expect(Str.split(sambaFiles, "\n")).toEqual([
        "/var/lib/samba/private/infra-as-effect-ada 600",
        "/var/lib/samba/private/infra-as-effect-wojtek 600",
      ]);

      // Two backups of the notes, the second after a change; one of the files.
      yield* Dev.inGuest(app, `docker exec notes-app sh -c 'echo first > /data/notes.txt'`);
      yield* Dev.inGuest(app, "head -c 100000 /dev/urandom > /srv/notes-files/report.bin");
      yield* Dev.inGuest(app, Restic.jobScriptPath(notes.name));
      yield* Dev.inGuest(app, Restic.jobScriptPath(files.name));
      const first = yield* Dev.inGuest(
        app,
        "docker exec notes-app sha256sum /data/notes.txt | cut -d' ' -f1",
      );
      yield* Dev.inGuest(app, `docker exec notes-app sh -c 'echo second > /data/notes.txt'`);
      yield* Dev.inGuest(app, Restic.jobScriptPath(notes.name));
      const second = yield* Dev.inGuest(
        app,
        "docker exec notes-app sha256sum /data/notes.txt | cut -d' ' -f1",
      );
      expect(second).not.toBe(first);

      // The older snapshot brings back the changed file as it was; the newest as it is.
      const taken = yield* Restic.snapshots(notes).pipe(Effect.provideService(SshClient, ssh));
      expect(taken).toHaveLength(2);
      // The second writer reads the same repository.
      const seen = yield* Restic.snapshots({ ...notes, host: storage.address }).pipe(
        Effect.provideService(SshClient, ssh),
      );
      expect(Arr.map(seen, (snapshot) => snapshot.id)).toEqual(
        Arr.map(taken, (snapshot) => snapshot.id),
      );
      const oldest = yield* Effect.fromOption(Arr.head(taken));
      const restored = yield* Restic.restore(notes, {
        snapshot: oldest.short_id,
        into: "/var/tmp/restore-first",
      }).pipe(Effect.provideService(SshClient, ssh));
      expect(restored.id).toBe(oldest.id);
      const restoredFirst = yield* sha256(app, "/var/tmp/restore-first/notes.txt");
      expect(restoredFirst).toBe(first);
      yield* Restic.restore(notes, { snapshot: "latest", into: "/var/tmp/restore-latest" }).pipe(
        Effect.provideService(SshClient, ssh),
      );
      const restoredLatest = yield* sha256(app, "/var/tmp/restore-latest/notes.txt");
      expect(restoredLatest).toBe(second);
      yield* Restic.restore(files, { snapshot: "latest", into: "/var/tmp/restore-files" }).pipe(
        Effect.provideService(SshClient, ssh),
      );
      const restoredReport = yield* sha256(app, "/var/tmp/restore-files/report.bin");
      const report = yield* sha256(app, "/srv/notes-files/report.bin");
      expect(restoredReport).toBe(report);
      yield* Dev.inGuest(
        app,
        "rm -r /var/tmp/restore-first /var/tmp/restore-latest /var/tmp/restore-files",
      );

      // Every pack read back and its hashes checked.
      const checked = yield* Restic.check(notes, { readData: true }).pipe(
        Effect.provideService(SshClient, ssh),
      );
      expect(checked).toContain("no errors were found");

      // Nothing changed: the second plan is empty.
      const again = yield* stack.plan(lab(props));
      expect(changes(again)).toEqual([]);

      // A job that meets another host key refuses it and alerts. Put back, it backs up again.
      const knownHosts = "/etc/infra-backup/ssh/known_hosts";
      const pinned = yield* Dev.inGuest(app, `cat ${knownHosts}`);
      yield* Dev.inGuest(app, `echo '${storage.address} ${wrongHostKey}' > ${knownHosts}`);
      const failed = yield* Process.exec("docker", [
        "exec",
        app.name,
        Restic.jobScriptPath(notes.name),
      ]);
      expect(failed.exitCode).toBe(1);
      const alerts = yield* Dev.inGuest(app, `cat ${alertLog}`);
      expect(alerts).toContain("backup notes-notes on");
      expect(alerts).toContain("unable to open repository");
      yield* Dev.inGuest(app, `printf '%s\\n' '${pinned}' > ${knownHosts} && rm ${alertLog}`);
      // Data that isn't there (a dataset not mounted) fails its job: no empty snapshot.
      yield* Dev.inGuest(app, "mv /srv/notes-files /srv/notes-files.away");
      const missing = yield* Process.exec("docker", [
        "exec",
        app.name,
        Restic.jobScriptPath(files.name),
      ]);
      expect(missing.exitCode).toBe(1);
      const missingAlert = yield* Dev.inGuest(app, `cat ${alertLog}`);
      expect(missingAlert).toContain("/srv/notes-files is missing");
      yield* Dev.inGuest(app, `mv /srv/notes-files.away /srv/notes-files && rm ${alertLog}`);
      const filesKept = yield* Restic.snapshots(files).pipe(Effect.provideService(SshClient, ssh));
      expect(filesKept).toHaveLength(1);
      // Three more of one past day: retention, which the next backup runs, keeps that day's newest, and the oldest of
      // all while its buckets aren't full.
      yield* Dev.inGuest(
        app,
        `set -e; for hour in 10 11 12; do /etc/infra-backup/restic --mount type=bind,source=/srv/notes-files,target=/backup/${notes.name},readonly -- backup --quiet --tag ${notes.name} --time "${pastDay} $hour:00:00" /backup/${notes.name}; done`,
      );
      yield* Dev.inGuest(app, Restic.jobScriptPath(notes.name));
      const after = yield* Restic.snapshots(notes).pipe(Effect.provideService(SshClient, ssh));
      const times = Arr.map(after, (snapshot) => Str.slice(0, 13)(snapshot.time));
      expect(Arr.filter(times, Str.startsWith(pastDay))).toEqual([
        `${pastDay}T10`,
        `${pastDay}T12`,
      ]);
      const newest = yield* Effect.fromOption(Arr.last(after));
      expect(Arr.map(taken, (snapshot) => snapshot.id)).not.toContain(newest.id);

      // Samba: the share's folder on the machine is the guest user's through the ID mapping (101000 is 1000).
      const folder = yield* Dev.inGuest(storage, "stat -c '%u:%g %a' /tank/files/wojtek");
      expect(folder).toBe("101000:101000 770");
      const smbclientAs = (login: string, args: ReadonlyArray<string>) =>
        Process.exec("docker", [
          "run",
          "--rm",
          "--network",
          stage.network,
          "--dns-search",
          ".",
          smbclient,
          "smbclient",
          `//${storage.address}/files`,
          "--user",
          login,
          ...args,
        ]);
      // A password made for this run only.
      const own = `wojtek%${Redacted.value(sambaPassword)}`;
      const smb = (script: string) =>
        smbclientAs(own, ["--max-protocol", "SMB3", "--command", script]).pipe(
          Effect.filterOrFail(({ exitCode }) => exitCode === 0),
          Effect.map(({ stdout }) => stdout),
        );
      yield* smb("put /etc/os-release hello.txt");
      const uploaded = yield* Dev.inGuest(storage, "stat -c '%u:%g' /tank/files/wojtek/hello.txt");
      expect(uploaded).toBe("101000:101000");
      const uploadedInGuest = yield* Dev.inGuest(
        storage,
        "stat -c '%U' /srv/files/wojtek/hello.txt",
      );
      expect(uploadedInGuest).toBe("wojtek");
      const served = yield* smb("get hello.txt -");
      expect(served).toContain("Alpine Linux");
      yield* Dev.inGuest(storage, "rm /tank/files/wojtek/hello.txt");
      // Nobody else: not with another password, not a user Samba doesn't know (no guest), not one whose share it isn't.
      // And not over an older protocol.
      const list = ["--command", "ls"];
      const refusals = yield* Effect.forEach(
        [
          smbclientAs("wojtek%wrong", list),
          smbclientAs(`nobody-here${Str.slice("wojtek".length)(own)}`, list),
          smbclientAs(`ada${Str.slice("wojtek".length)(own)}`, list),
          smbclientAs(own, ["--max-protocol", "SMB2", ...list]),
        ],
        Effect.map(({ exitCode, stdout, stderr }) => ({
          exitCode,
          status: /NT_STATUS_\w+/.exec(stdout + stderr)?.[0],
        })),
        { concurrency: 1 },
      );
      expect(refusals).toEqual([
        { exitCode: 1, status: "NT_STATUS_LOGON_FAILURE" },
        { exitCode: 1, status: "NT_STATUS_LOGON_FAILURE" },
        { exitCode: 1, status: "NT_STATUS_ACCESS_DENIED" },
        { exitCode: 1, status: "NT_STATUS_NOT_SUPPORTED" },
      ]);

      yield* stack.destroy();
      const afterDestroy = yield* Effect.all([leftovers(storage), leftovers(app)], {
        concurrency: 1,
      });
      expect(afterDestroy).toEqual(before);
    }).pipe(
      // A failed run removes what it deployed too, while the guests are still there.
      Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
    ),
);
