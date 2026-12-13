/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
import { expect } from "bun:test";
import * as Test from "@alchemy.run/test/Bun";
import { adopt, OwnedBySomeoneElse } from "alchemy/AdoptPolicy";
import * as Plan from "alchemy/Plan";
import { State } from "alchemy/State";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Process from "../../../src/lib/Process.ts";
import { CertificateAuthority } from "../../../src/lib/Ssh/CertificateAuthority.ts";
import {
  makeIdentity,
  type Options,
  SshClient,
  SshConnectionError,
} from "../../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../../src/providers/Host/index.ts";
import * as Dev from "../../fixtures/DevGuests.ts";

// The stage starts in `beforeAll`, after the providers are declared: their SshClient waits for its options.
const signedLogin = Deferred.makeUnsafe<Options>();
const unsignedLogin = Deferred.makeUnsafe<Options>();

const providersFor = (login: Deferred.Deferred<Options>) =>
  Host.providers().pipe(
    Layer.provide(
      login.pipe(
        Deferred.await,
        Effect.flatMap(SshClient.make),
        Layer.effect(SshClient),
        Layer.orDie,
      ),
    ),
  );

const { test, beforeAll } = Test.make({ providers: providersFor(signedLogin) });
// The same providers, logging in with a key that has no certificate.
const unsigned = Test.make({ providers: providersFor(unsignedLogin) });

/** The guest's container, once the stage runs. */
const guestName = Deferred.makeUnsafe<string>();
/** An SshClient that runs scripts in the guest as `nobody`, who may not read everything root may. */
const nobodyClient = Effect.gen(function* () {
  const name = yield* Deferred.await(guestName);
  const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  return SshClient.of({
    config: "",
    exec: (_host, script) =>
      Process.exec("docker", ["exec", "--user", "65534:65534", name, "sh", "-c", script]).pipe(
        Effect.provide(services),
        Effect.orDie,
      ),
    run: () => Effect.die("these tests only observe"),
  });
});
// The providers, observing as `nobody`.
const asNobody = Test.make({
  providers: Host.providers().pipe(Layer.provide(Layer.effect(SshClient, nobodyClient))),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Dev.make({ name: "host", guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(signedLogin, {
      identity,
      knownHosts: stage.knownHosts,
      user: "root",
    });
    yield* Deferred.succeed(guestName, guest.name);
    yield* Deferred.succeed(unsignedLogin, {
      identity: { key: identity.key, certificate: `${identity.key}-missing-cert.pub` },
      knownHosts: stage.knownHosts,
      user: "root",
    });
    return { guest };
  }),
  { timeout: 300_000 },
);

/** Runs `script` in the guest without SSH: what the tests observe does not go through the provider's transport. */
const inGuest = (guest: Dev.Guest, script: string) =>
  Process.exec("docker", ["exec", guest.name, "sh", "-c", script]);

const stdoutInGuest = (guest: Dev.Guest, script: string) =>
  Process.run("docker", ["exec", guest.name, "sh", "-c", script]).pipe(Effect.map(Str.trim));

/** Whether `script` exits 0 in the guest. */
const succeedsInGuest = (guest: Dev.Guest, script: string) =>
  inGuest(guest, script).pipe(Effect.map((output) => output.exitCode === 0));

/** Drops `revision` from the stored output of `fqn`: a command stored before commands had one. */
const withoutRevision = (fqn: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    for (const stack of yield* state.listStacks()) {
      for (const stage of yield* state.listStages(stack)) {
        const record = yield* state.get({ stack, stage, fqn });
        if (record === undefined || !Predicate.hasProperty(record, "attr")) continue;
        if (!Predicate.isObject(record.attr)) continue;
        const { revision: _, ...attr } = record.attr;
        yield* state.set({ stack, stage, fqn, value: { ...record, attr } });
      }
    }
  });

/** Every planned action, by logical id; deletions included. */
const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );

const lighttpdConf = (tag: string) => `server.document-root = "/var/www/localhost/htdocs"
server.port = 8080
server.username = "lighttpd"
server.groupname = "lighttpd"
server.pid-file = "/run/lighttpd.pid"
server.tag = "${tag}"
`;

/** lighttpd from its package, configured by two files, running, restarted when its configuration changes. */
const site = (host: string, tag: string) =>
  Effect.gen(function* () {
    const lighttpd = yield* Host.Package("lighttpd", { host, name: "lighttpd" });
    // The package ships a default configuration: taking it over is an adoption.
    const config = yield* Host.File("lighttpd-conf", {
      host: lighttpd.host,
      path: "/etc/lighttpd/lighttpd.conf",
      content: lighttpdConf(tag),
    }).pipe(adopt(true));
    yield* Host.File("index", {
      host: lighttpd.host,
      path: "/var/www/localhost/htdocs/index.html",
      content: "hello\n",
      mode: "0640",
      owner: "lighttpd",
      group: "lighttpd",
    });
    yield* Host.Service("lighttpd-service", {
      host: lighttpd.host,
      name: "lighttpd",
      restartOn: [config.revision],
    });
    return { config: config.sha256 };
  });

/** The Server header lighttpd answers with, its process id, and when that process started, in clock ticks since boot. */
const served = (guest: Dev.Guest) =>
  Effect.all(
    {
      server: stdoutInGuest(
        guest,
        "wget -S -O /dev/null http://127.0.0.1:8080/index.html 2>&1 | sed -n 's/^ *Server: //p'",
      ),
      pid: stdoutInGuest(guest, "cat /run/lighttpd.pid"),
      started: stdoutInGuest(guest, "cut -d' ' -f22 /proc/$(cat /run/lighttpd.pid)/stat"),
    },
    { concurrency: 1 },
  );

test.provider(
  "a package, its files and its service deploy over SSH, plan nothing the second time, restart on a change and are removed with the stack",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();

      const deployed = yield* stack.deploy(site(guest.address, "v1"));
      // Every command of the deploy went over one SSH connection. The stack's scope keeps it open: in this
      // harness that is the test file's, so it outlives the deploy (test/Ssh proves closing it ends it).
      const connections = yield* stdoutInGuest(
        guest,
        `netstat -tn | awk '$4 ~ /:22$/ && $6 == "ESTABLISHED"' | wc -l`,
      );
      expect(connections).toBe("1");
      const state = yield* Effect.all(
        {
          world: stdoutInGuest(guest, "grep -x lighttpd /etc/apk/world"),
          config: stdoutInGuest(guest, "cat /etc/lighttpd/lighttpd.conf"),
          configHash: stdoutInGuest(guest, "sha256sum /etc/lighttpd/lighttpd.conf | cut -d' ' -f1"),
          index: stdoutInGuest(guest, "stat -c '%a %U %G' /var/www/localhost/htdocs/index.html"),
          runlevel: stdoutInGuest(guest, "readlink /etc/runlevels/default/lighttpd"),
        },
        { concurrency: "unbounded" },
      );
      expect(state).toEqual({
        world: "lighttpd",
        config: Str.trim(lighttpdConf("v1")),
        configHash: deployed.config,
        index: "640 lighttpd lighttpd",
        runlevel: "/etc/init.d/lighttpd",
      });
      const first = yield* served(guest);
      expect(first.server).toBe("v1");

      // Nothing changed: every resource plans a noop.
      const again = yield* stack.plan(site(guest.address, "v1"));
      expect(actions(again)).toEqual({
        lighttpd: "noop",
        "lighttpd-conf": "noop",
        index: "noop",
        "lighttpd-service": "noop",
      });
      // Deploying it anyway writes nothing and restarts nothing.
      yield* stack.deploy(site(guest.address, "v1"));
      const redeployed = yield* served(guest);
      expect(redeployed).toEqual(first);

      // A new configuration rewrites the file and restarts the service.
      const changed = yield* stack.plan(site(guest.address, "v2"));
      expect(actions(changed)).toEqual({
        lighttpd: "noop",
        "lighttpd-conf": "update",
        index: "noop",
        "lighttpd-service": "update",
      });
      yield* stack.deploy(site(guest.address, "v2"));
      const second = yield* served(guest);
      expect(second.server).toBe("v2");
      expect(second.pid).not.toBe(first.pid);

      // Changed by hand on the guest: the plan reads the guest, not the state, and the deploy puts it back.
      yield* inGuest(
        guest,
        "echo edited > /var/www/localhost/htdocs/index.html && chmod 0666 /var/www/localhost/htdocs/index.html && rc-service lighttpd stop",
      );
      const drifted = yield* stack.plan(site(guest.address, "v2"));
      expect(actions(drifted)).toEqual({
        lighttpd: "noop",
        "lighttpd-conf": "noop",
        index: "update",
        "lighttpd-service": "update",
      });
      yield* stack.deploy(site(guest.address, "v2"));
      const restored = yield* stdoutInGuest(
        guest,
        "stat -c '%a' /var/www/localhost/htdocs/index.html && cat /var/www/localhost/htdocs/index.html",
      );
      expect(restored).toBe("640\nhello");
      const third = yield* served(guest);
      expect(third.server).toBe("v2");

      // A restart that fails, here because the init script cannot stop lighttpd, leaves the old process serving
      // the old configuration: the deploy fails instead of recording the new one as running.
      yield* stdoutInGuest(
        guest,
        `printf '\\nstop_pre() { return 1; }\\n' >> /etc/init.d/lighttpd`,
      );
      const rejected: unknown = yield* Effect.flip(stack.deploy(site(guest.address, "v3")));
      expect(rejected).toBeInstanceOf(Host.ServiceStartFailed);
      const stillServed = yield* served(guest);
      expect(stillServed).toEqual(third);
      yield* stdoutInGuest(guest, "sed -i '$d' /etc/init.d/lighttpd");
      yield* stack.deploy(site(guest.address, "v2"));

      yield* stack.destroy();
      const left = yield* Effect.all(
        {
          installed: succeedsInGuest(guest, "apk info -e lighttpd"),
          world: succeedsInGuest(guest, "grep -x lighttpd /etc/apk/world"),
          config: succeedsInGuest(guest, "[ -e /etc/lighttpd/lighttpd.conf ]"),
          index: succeedsInGuest(guest, "[ -e /var/www/localhost/htdocs/index.html ]"),
          runlevel: succeedsInGuest(guest, "[ -e /etc/runlevels/default/lighttpd ]"),
          running: succeedsInGuest(guest, "pgrep lighttpd"),
        },
        { concurrency: "unbounded" },
      );
      expect(left).toEqual({
        installed: false,
        world: false,
        config: false,
        index: false,
        runlevel: false,
        running: false,
      });
    }),
  { timeout: 300_000 },
);

test.provider(
  "a configuration edited on the host and loaded by a manual restart is put back, and its service restarted onto it",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();
      yield* stack.deploy(site(guest.address, "v1"));
      const managed = yield* served(guest);
      expect(managed.server).toBe("v1");

      yield* inGuest(
        guest,
        'sed -i \'s/"v1"/"by-hand"/\' /etc/lighttpd/lighttpd.conf && rc-service lighttpd restart',
      );
      const byHand = yield* served(guest);
      expect(byHand.server).toBe("by-hand");

      const drifted = yield* stack.plan(site(guest.address, "v1"));
      expect(actions(drifted)).toEqual({
        lighttpd: "noop",
        "lighttpd-conf": "update",
        index: "noop",
        "lighttpd-service": "update",
      });
      yield* stack.deploy(site(guest.address, "v1"));
      const restored = yield* served(guest);
      expect(restored.server).toBe("v1");
      expect(restored.started).not.toBe(byHand.started);

      const again = yield* stack.plan(site(guest.address, "v1"));
      expect(actions(again)).toEqual({
        lighttpd: "noop",
        "lighttpd-conf": "noop",
        index: "noop",
        "lighttpd-service": "noop",
      });
      yield* stack.destroy();
    }),
  { timeout: 300_000 },
);

test.provider(
  "a command runs only while its check fails, and its undo runs when it is removed",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      const marker = Host.Command("marker", {
        host: guest.address,
        run: "mkdir /srv/marker && date +%s%N > /srv/marker/at",
        check: "[ -d /srv/marker ]",
        undo: "rm -r /srv/marker",
      });
      yield* stack.destroy();

      const made = yield* stack.deploy(marker);
      const at = yield* stdoutInGuest(guest, "cat /srv/marker/at");
      const again = yield* stack.plan(marker);
      expect(actions(again)).toEqual({ marker: "noop" });
      const kept = yield* stack.deploy(marker);
      const stillAt = yield* stdoutInGuest(guest, "cat /srv/marker/at");
      expect(stillAt).toBe(at);
      // Not run again: what reads its state needn't restart.
      expect(kept.revision).toBe(made.revision);

      yield* inGuest(guest, "rm -r /srv/marker");
      const drifted = yield* stack.plan(marker);
      expect(actions(drifted)).toEqual({ marker: "update" });
      const redone = yield* stack.deploy(marker);
      const back = yield* succeedsInGuest(guest, "[ -d /srv/marker ]");
      expect(back).toBe(true);
      // Run again: a new revision, so what reads its state at start is replaced.
      expect(redone.revision).not.toBe(made.revision);

      // Stored before commands had a revision: one update gives it one, then nothing is planned.
      yield* withoutRevision("marker");
      const old = yield* stack.plan(marker);
      expect(actions(old)).toEqual({ marker: "update" });
      const given = yield* stack.deploy(marker);
      expect(given.revision).toBeString();
      const settled = yield* stack.plan(marker);
      expect(actions(settled)).toEqual({ marker: "noop" });

      yield* stack.destroy();
      const left = yield* succeedsInGuest(guest, "[ -e /srv/marker ]");
      expect(left).toBe(false);
    }),
  { timeout: 120_000 },
);

test.provider(
  "a deploy cut short right after a command's run gives it a new revision when the next deploy finishes it",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      // The check fails to answer once, right after the run, when /srv/flaky-once is there.
      const flaky = Host.Command("flaky", {
        host: guest.address,
        run: "touch /srv/flaky",
        check:
          "if [ -e /srv/flaky ] && [ -e /srv/flaky-once ]; then rm /srv/flaky-once; exit 2; fi; [ -e /srv/flaky ]",
        undo: "rm /srv/flaky",
      });
      yield* stack.destroy();
      const made = yield* stack.deploy(flaky);

      yield* inGuest(guest, "rm /srv/flaky && touch /srv/flaky-once");
      const cut: unknown = yield* Effect.flip(stack.deploy(flaky));
      expect(cut).toBeInstanceOf(Host.UnexpectedOutput);
      const ran = yield* succeedsInGuest(guest, "[ -e /srv/flaky ]");
      expect(ran).toBe(true);
      // The state holds now, but what reads it must still start anew.
      const finished = yield* stack.deploy(flaky);
      expect(finished.revision).not.toBe(made.revision);

      yield* stack.destroy();
      const left = yield* stdoutInGuest(guest, "ls /srv");
      expect(left).toBe("");
    }),
  { timeout: 120_000 },
);

test.provider(
  "a command whose check changes undoes the old state before it brings about the new",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      // The new state can come about only once the old is undone.
      const marker = (name: string) =>
        Host.Command("marker", {
          host: guest.address,
          run: `[ ! -e /srv/old ] && touch /srv/${name}`,
          check: `[ -e /srv/${name} ]`,
          undo: `rm /srv/${name}`,
        });
      yield* stack.destroy();

      yield* stack.deploy(marker("old"));
      const changed = yield* stack.plan(marker("new"));
      expect(actions(changed)).toEqual({ marker: "replace" });
      yield* stack.deploy(marker("new"));
      const markers = yield* stdoutInGuest(guest, "ls /srv");
      expect(markers).toBe("new");

      yield* stack.destroy();
      const left = yield* stdoutInGuest(guest, "ls /srv");
      expect(left).toBe("");
    }),
  { timeout: 120_000 },
);

test.provider(
  "a command whose check still fails after it ran fails the deploy",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();
      const error: unknown = yield* Effect.flip(
        stack.deploy(
          Host.Command("broken", {
            host: guest.address,
            run: "true",
            check: "[ -e /srv/never ]",
            undo: "true",
          }),
        ),
      );
      expect(error).toBeInstanceOf(Host.CommandCheckFailed);
      yield* stack.destroy();
    }),
  { timeout: 120_000 },
);

test.provider(
  "a file that exists before its first deploy is not taken over without adoption",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* inGuest(guest, "echo theirs > /srv/theirs");
      yield* stack.destroy();
      const error: unknown = yield* Effect.flip(
        stack.deploy(
          Host.File("theirs", { host: guest.address, path: "/srv/theirs", content: "ours\n" }),
        ),
      );
      expect(error).toBeInstanceOf(OwnedBySomeoneElse);
      const content = yield* stdoutInGuest(guest, "cat /srv/theirs");
      expect(content).toBe("theirs");
      yield* stack.destroy();
      yield* inGuest(guest, "rm /srv/theirs");
    }),
  { timeout: 120_000 },
);

unsigned.test.provider(
  "a deploy whose login has no certificate cannot reach the host",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      const error: unknown = yield* Effect.flip(
        stack.deploy(
          Host.File("unreachable", { host: guest.address, path: "/srv/unreachable", content: "" }),
        ),
      );
      expect(error).toBeInstanceOf(SshConnectionError);
      expect(String(error)).toContain("Permission denied (publickey)");
      const written = yield* succeedsInGuest(guest, "[ -e /srv/unreachable ]");
      expect(written).toBe(false);
    }),
  { timeout: 120_000 },
);

asNobody.test.provider(
  "a file under a directory the login may not search is unreadable, not absent",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* inGuest(guest, "mkdir -m 700 /srv/closed && echo theirs > /srv/closed/file");
      const error: unknown = yield* Effect.flip(
        stack.plan(
          Host.File("closed", { host: guest.address, path: "/srv/closed/file", content: "ours\n" }),
        ),
      );
      expect(error).toBeInstanceOf(Host.UnexpectedOutput);
      expect(String(error)).toContain("Permission denied");
      yield* inGuest(guest, "rm -r /srv/closed");
    }),
  { timeout: 120_000 },
);

asNobody.test.provider(
  "an installed package whose world file the login may not read is unreadable, not absent",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      const ssh = Host.Package("ssh", { host: guest.address, name: "openssh-server" }).pipe(
        adopt(true),
      );
      const readable = yield* stack.plan(ssh);
      expect(actions(readable)).toEqual({ ssh: "adopted" });
      yield* inGuest(guest, "chmod 600 /etc/apk/world");
      const error: unknown = yield* Effect.flip(stack.plan(ssh));
      yield* inGuest(guest, "chmod 644 /etc/apk/world");
      expect(error).toBeInstanceOf(Host.UnexpectedOutput);
      expect(String(error)).toContain("Permission denied");
    }),
  { timeout: 120_000 },
);

test.provider(
  "a file's owner and group are names and its path names a file: anything else fails before it is written",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();
      const file = (props: Partial<Host.FileProps>) =>
        Host.File("invalid", { host: guest.address, path: "/srv/invalid", content: "", ...props });
      const invalid = [
        { owner: "0" },
        { group: "0" },
        { owner: "" },
        { group: "" },
        { path: "/srv/invalid/" },
      ];
      const errors = yield* Effect.forEach(
        invalid,
        (props) => Effect.flip(stack.deploy(file(props))),
        {
          concurrency: 1,
        },
      );
      expect(Arr.map(errors, (error) => Schema.is(Host.InvalidHostProps)(error))).toEqual(
        Arr.map(invalid, () => true),
      );
      const written = yield* succeedsInGuest(guest, "[ -e /srv/invalid ]");
      expect(written).toBe(false);
      yield* stack.destroy();
      yield* inGuest(guest, "rm -rf /srv/invalid");
    }),
  { timeout: 120_000 },
);

test.provider(
  "a file's owner may be a name that starts with a digit",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();
      yield* inGuest(guest, "adduser -D 1svc");
      const file = Host.File("digit", {
        host: guest.address,
        path: "/srv/digit",
        content: "",
        owner: "1svc",
        group: "1svc",
      });
      yield* stack.deploy(file);
      const owner = yield* stdoutInGuest(guest, "stat -c '%U:%G' /srv/digit");
      expect(owner).toBe("1svc:1svc");
      const again = yield* stack.plan(file);
      expect(actions(again)).toEqual({ digit: "noop" });
      yield* stack.destroy();
      yield* inGuest(guest, "deluser --remove-home 1svc");
    }),
  { timeout: 120_000 },
);
