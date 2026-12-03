/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// Backups and Samba on two dev guests, deployed over SSH. The first stands in for torus: `/tank` (a volume of its
// own), the restic repository in `/tank/backups`, and the NAS guest's Samba serving `/tank/files`, bind-mounted
// ID-mapped as into an unprivileged guest. The second runs an app whose data is backed up there over SFTP. The
// repository's password comes from an OpenBao dev server. smbclient asks Samba from a container on this computer.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import { DockerEnvironment } from "@alchemy.run/docker/Docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Namespace from "alchemy/Namespace";
import * as Plan from "alchemy/Plan";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Components from "../../src/Components/index.ts";
import * as DockerSsh from "../../src/Docker/index.ts";
import * as Host from "../../src/Host/index.ts";
import * as OpenBao from "../../src/OpenBao/index.ts";
import * as Process from "../../src/Process.ts";
import { CertificateAuthority } from "../../src/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../src/Ssh/SshClient.ts";
import * as Dev from "../../src/Stages/Dev.ts";
import * as OpenBaoStage from "../../src/Stages/OpenBao.ts";

const { Data, Restic } = Components;

/** The image infra-as-effect's dev guests are built on. */
const alpine: Components.PinnedImage = {
  name: "docker.io/library/alpine",
  tag: "3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf",
};
const ref = (image: Components.PinnedImage) => `${image.name}:${image.tag}`;

/** Where the app's backup failures go, on its guest. */
const alertLog = "/tmp/infra-backup-alerts";
const sambaUid = 1000;

const login = Deferred.makeUnsafe<Options>();
const dockerConfig = Deferred.makeUnsafe<string>();

const { test, beforeAll } = Test.make({
  providers: Layer.mergeAll(DockerSsh.providers, Host.providers, Components.providers).pipe(
    Layer.provide(
      Layer.effect(SshClient, Deferred.await(login).pipe(Effect.flatMap(SshClient.make))),
    ),
    Layer.provide(
      Layer.effect(
        DockerEnvironment,
        Deferred.await(dockerConfig).pipe(
          Effect.map((directory) => ({ DOCKER_CONFIG: directory })),
        ),
      ),
    ),
    Layer.orDie,
  ),
});

const docker = (args: ReadonlyArray<string>, options?: { readonly stdin?: string }) =>
  Process.run("docker", args, options).pipe(Effect.map(Str.trim));

/** Runs `script` in the guest without SSH: what the tests observe does not go through the providers. */
const inGuest = (guest: Dev.Guest, script: string) =>
  docker(["exec", guest.name, "sh", "-c", script]);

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
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Dev.make({ guests: 2 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const storage = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const app = yield* Effect.fromOption(Arr.get(stage.guests, 1));
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const options: Options = { identity, knownHosts: stage.knownHosts, user: "root" };
    // A login the guests' CA signed for the repository's account: what its keys alone must keep out.
    const resticIdentity = yield* makeIdentity({ principals: ["restic"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(login, options);
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-backups-test-" });
    const config = path.join(directory, "docker");
    yield* fs.makeDirectory(config);
    yield* Deferred.succeed(dockerConfig, config);

    // The storage machine: the pool's backups dataset, and the files dataset in the NAS guest, ID-mapped as for an
    // unprivileged guest. Its own host key, which writers pin, and another that is not its.
    yield* inGuest(storage, "mkdir /tank/backups /tank/files");
    yield* Dev.bindMount(storage, {
      source: "/tank/files",
      target: "/srv/files",
      idOffset: 100_000,
    });
    const hostKeyLine = yield* inGuest(storage, "cat /etc/ssh/ssh_host_ed25519_key.pub");
    const hostKey = keyOf(hostKeyLine);
    const other = path.join(directory, "other");
    yield* Process.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", other]);
    const otherLine = yield* fs.readFileString(`${other}.pub`);
    const wrongHostKey = keyOf(otherLine);

    // The secrets, in OpenBao; the stack reads them with a token that may read only them.
    const bao = yield* OpenBaoStage.make({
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

    // smbclient, in a container on this computer, built here: Alpine's samba-client.
    const smbclient = yield* Effect.acquireRelease(
      docker(["build", "--quiet", "--label", "infra-as-effect.test=backups", "-"], {
        stdin: `FROM ${ref(alpine)}\nRUN apk add --no-cache samba-client\n`,
      }),
      (image) => docker(["image", "rm", image]).pipe(Effect.ignore),
    );
    const ssh = yield* SshClient.make(options);
    return {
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
  { timeout: 600_000 },
);

/** The job a declaration made: these declare backups, never exemptions. */
const jobOf = (declared: Components.Data.Declared) =>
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
  props: { readonly target: Components.Target; readonly backups: Components.Restic.Client },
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
      const image = yield* Components.pinnedImage("image", alpine, target);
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
    const storage: Components.Target = { host: props.storage.address, context: storageEngine };
    const app: Components.Target = { host: props.app.address, context: appEngine };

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

    yield* Components.Samba("samba", {
      guest: storage,
      node: props.storage.address,
      idOffset: 100_000,
      dataset: { node: "/tank/files", guest: "/srv/files" },
      users: { wojtek: { uid: sambaUid, password: props.sambaPassword } },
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
      containers: inGuest(guest, "docker ps -a --format '{{.Names}}'"),
      volumes: inGuest(guest, "docker volume ls -q"),
      images: inGuest(guest, "docker images -a -q --no-trunc"),
      packages: inGuest(guest, "cat /etc/apk/world"),
      users: inGuest(guest, "cut -d: -f1 /etc/passwd /etc/group | sort"),
      files: inGuest(
        guest,
        "ls -A /etc/periodic/daily /etc/ssh/sshd_config.d /etc/samba /srv /tank /tank/backups /tank/files /var/tmp; ls /etc | grep -c infra || true",
      ),
      // Enabled at boot, and running.
      services: inGuest(
        guest,
        'rc-update show default | awk \'{print $1}\'; for s in /etc/init.d/*; do rc-service --quiet "${s##*/}" status >/dev/null 2>&1 && echo "running ${s##*/}"; done; true',
      ),
    },
    { concurrency: 1 },
  );

/** The resources a plan changes, with what it does to each. */
const changes = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.flatMap(Plan.describePlan(plan).resources, (row) =>
      row.action === "noop" ? [] : [[row.logicalId, row.action] as const],
    ),
  );

const sha256 = (guest: Dev.Guest, file: string) =>
  inGuest(guest, `sha256sum ${file} | cut -d' ' -f1`);

test.provider(
  "a component's data is backed up into restic over SFTP and restored from an older snapshot; a wrong host key is refused; Samba serves the files dataset with the guest's owner; nothing is left behind",
  (stack) =>
    Effect.gen(function* () {
      const {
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
      const notes: Components.Restic.Deployed = deployed.notes;
      const files: Components.Restic.Deployed = deployed.files;
      expect(notes.name).toBe("notes-notes");
      expect(files.name).toBe("notes-files");
      const scheduled = yield* inGuest(app, "run-parts --test /etc/periodic/daily");
      expect(Str.split(scheduled, "\n")).toEqual([
        "/etc/periodic/daily/infra-backup-notes-files",
        "/etc/periodic/daily/infra-backup-notes-notes",
      ]);
      yield* inGuest(app, "rc-service crond status");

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

      // Two backups of the notes, the second after a change; one of the files.
      yield* inGuest(app, `docker exec notes-app sh -c 'echo first > /data/notes.txt'`);
      yield* inGuest(app, "head -c 100000 /dev/urandom > /srv/notes-files/report.bin");
      yield* inGuest(app, Restic.jobScriptPath(notes.name));
      yield* inGuest(app, Restic.jobScriptPath(files.name));
      const first = yield* inGuest(
        app,
        "docker exec notes-app sha256sum /data/notes.txt | cut -d' ' -f1",
      );
      yield* inGuest(app, `docker exec notes-app sh -c 'echo second > /data/notes.txt'`);
      yield* inGuest(app, Restic.jobScriptPath(notes.name));
      const second = yield* inGuest(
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
      yield* inGuest(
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
      expect(changes(again)).toEqual({});

      // A job that meets another host key refuses it and alerts. Put back, it backs up again.
      const knownHosts = "/etc/infra-backup/ssh/known_hosts";
      const pinned = yield* inGuest(app, `cat ${knownHosts}`);
      yield* inGuest(app, `echo '${storage.address} ${wrongHostKey}' > ${knownHosts}`);
      const failed = yield* Process.exec("docker", [
        "exec",
        app.name,
        Restic.jobScriptPath(notes.name),
      ]);
      expect(failed.exitCode).toBe(1);
      const alerts = yield* inGuest(app, `cat ${alertLog}`);
      expect(alerts).toContain("backup notes-notes on");
      expect(alerts).toContain("unable to open repository");
      yield* inGuest(app, `printf '%s\\n' '${pinned}' > ${knownHosts} && rm ${alertLog}`);
      // Data that isn't there (a dataset not mounted) fails its job: no empty snapshot.
      yield* inGuest(app, "mv /srv/notes-files /srv/notes-files.away");
      const missing = yield* Process.exec("docker", [
        "exec",
        app.name,
        Restic.jobScriptPath(files.name),
      ]);
      expect(missing.exitCode).toBe(1);
      const missingAlert = yield* inGuest(app, `cat ${alertLog}`);
      expect(missingAlert).toContain("/srv/notes-files is missing");
      yield* inGuest(app, `mv /srv/notes-files.away /srv/notes-files && rm ${alertLog}`);
      const filesKept = yield* Restic.snapshots(files).pipe(Effect.provideService(SshClient, ssh));
      expect(filesKept).toHaveLength(1);
      yield* inGuest(app, Restic.jobScriptPath(notes.name));
      // Retention ran too: of one day's snapshots, restic keeps the newest, and the oldest while its buckets aren't
      // full.
      const after = yield* Restic.snapshots(notes).pipe(Effect.provideService(SshClient, ssh));
      const newest = yield* Effect.fromOption(Arr.last(taken));
      const kept = Arr.map(after, (snapshot) => snapshot.id);
      expect(kept).toHaveLength(2);
      expect(kept[0]).toBe(oldest.id);
      expect(kept[1]).not.toBe(newest.id);

      // Samba: the share's folder on the machine is the guest user's through the ID mapping (101000 is 1000).
      const folder = yield* inGuest(storage, "stat -c '%u:%g %a' /tank/files/wojtek");
      expect(folder).toBe("101000:101000 770");
      const smb = (command: string) =>
        docker([
          "run",
          "--rm",
          "--network",
          stage.network,
          "--dns-search",
          ".",
          smbclient,
          "smbclient",
          `//${storage.address}/files`,
          // A password made for this run only.
          "--user",
          `wojtek%${Redacted.value(sambaPassword)}`,
          "--max-protocol",
          "SMB3",
          "--command",
          command,
        ]);
      yield* smb("put /etc/os-release hello.txt");
      const uploaded = yield* inGuest(storage, "stat -c '%u:%g' /tank/files/wojtek/hello.txt");
      expect(uploaded).toBe("101000:101000");
      const uploadedInGuest = yield* inGuest(storage, "stat -c '%U' /srv/files/wojtek/hello.txt");
      expect(uploadedInGuest).toBe("wojtek");
      const served = yield* smb("get hello.txt -");
      expect(served).toContain("Alpine Linux");
      yield* inGuest(storage, "rm /tank/files/wojtek/hello.txt");

      yield* stack.destroy();
      const afterDestroy = yield* Effect.all([leftovers(storage), leftovers(app)], {
        concurrency: 1,
      });
      expect(afterDestroy).toEqual(before);
    }).pipe(
      // A failed run removes what it deployed too, while the guests are still there.
      Effect.onError(() => stack.destroy().pipe(Effect.ignore)),
    ),
  { timeout: 900_000 },
);
