/* oxlint-disable effecttsgo/any-unknown-in-error-context -- Alchemy's scratch stacks (test.provider) fail with any. */
// The Host provider on Debian: apt and systemd. test/providers/Host/Host.test.ts covers the rest on Alpine.
import { expect } from "bun:test";
import { adopt } from "alchemy/AdoptPolicy";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CertificateAuthority } from "../../../src/lib/Ssh/CertificateAuthority.ts";
import { makeIdentity, type Options, SshClient } from "../../../src/lib/Ssh/SshClient.ts";
import * as Host from "../../../src/providers/Host/index.ts";
import * as Debian from "../../fixtures/DebianGuests.ts";
import * as Dev from "../../fixtures/DevGuests.ts";
import { eventually } from "../../fixtures/Docker.ts";
import * as Test from "../../fixtures/Harness.ts";
import { actions } from "../../fixtures/Plan.ts";

const login = Deferred.makeUnsafe<Options>();

const { test, beforeAll } = Test.make({
  providers: Host.providers().pipe(
    Layer.provide(
      login.pipe(
        Deferred.await,
        Effect.flatMap(SshClient.make),
        Layer.effect(SshClient),
        Layer.orDie,
      ),
    ),
  ),
});

const fixture = beforeAll(
  Effect.gen(function* () {
    const ca = yield* CertificateAuthority.makeLocal;
    const stage = yield* Debian.make({ name: "host-debian", guests: 1 }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    const guest = yield* Effect.fromOption(Arr.get(stage.guests, 0));
    const identity = yield* makeIdentity({ principals: ["root"], validity: "1 hour" }).pipe(
      Effect.provideService(CertificateAuthority, ca),
    );
    yield* Deferred.succeed(login, { identity, knownHosts: stage.knownHosts, user: "root" });
    return { guest };
  }),
);

const lighttpdConf = (tag: string) => `server.document-root = "/var/www/html"
server.port = 8080
server.username = "www-data"
server.groupname = "www-data"
server.tag = "${tag}"
`;

const site = (host: string, tag: string) =>
  Effect.gen(function* () {
    const lighttpd = yield* Host.Package("lighttpd", { host, name: "lighttpd" });
    const config = yield* Host.File("lighttpd-conf", {
      host: lighttpd.host,
      path: "/etc/lighttpd/lighttpd.conf",
      content: lighttpdConf(tag),
    }).pipe(adopt(true));
    // Debian's package enables and starts its service: taking it over is an adoption.
    const service = yield* Host.Service("lighttpd-service", {
      host: lighttpd.host,
      name: "lighttpd",
      restartOn: [config.revision],
    }).pipe(adopt(true));
    return { running: service.running };
  });

/** systemd counts lighttpd as running before it listens. */
const served = (guest: Dev.Guest) =>
  Effect.all(
    {
      server: Dev.inGuest(
        guest,
        `perl -MIO::Socket::INET -e '$s = IO::Socket::INET->new("127.0.0.1:8080") or die; print $s "HEAD / HTTP/1.0\\r\\n\\r\\n"; while (<$s>) { print $1 if /^Server: (\\S+)/ }'`,
      ).pipe(eventually({ every: "100 millis", container: guest.name })),
      pid: Dev.inGuest(guest, "systemctl show --property=MainPID --value lighttpd"),
    },
    { concurrency: 1 },
  );

test.provider(
  "on Debian, a package installs with apt and its service runs under systemd, restarts on a change and goes with the stack",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();

      yield* stack.deploy(site(guest.address, "v1"));
      const state = yield* Effect.all(
        {
          manual: Dev.inGuest(guest, "apt-mark showmanual lighttpd"),
          enabled: Dev.inGuest(guest, "systemctl is-enabled lighttpd"),
        },
        { concurrency: "unbounded" },
      );
      expect(state).toEqual({ manual: "lighttpd", enabled: "enabled" });
      const first = yield* served(guest);
      expect(first.server).toBe("v1");

      const again = yield* stack.plan(site(guest.address, "v1"));
      expect(actions(again)).toEqual({
        lighttpd: "noop",
        "lighttpd-conf": "noop",
        "lighttpd-service": "noop",
      });

      yield* stack.deploy(site(guest.address, "v2"));
      const second = yield* served(guest);
      expect(second.server).toBe("v2");
      expect(second.pid).not.toBe(first.pid);

      // Stopped and disabled by hand: the plan sees it, the deploy puts it back.
      yield* Dev.inGuest(guest, "systemctl disable --now lighttpd");
      const drifted = yield* stack.plan(site(guest.address, "v2"));
      expect(actions(drifted)["lighttpd-service"]).toBe("update");
      yield* stack.deploy(site(guest.address, "v2"));
      const restored = yield* Dev.inGuest(
        guest,
        "systemctl is-enabled lighttpd && systemctl is-active lighttpd",
      );
      expect(restored).toBe("enabled\nactive");

      // A package that no source has fails with its own error.
      const missing: unknown = yield* Effect.flip(
        stack.deploy(Host.Package("missing", { host: guest.address, name: "no-such-package-x" })),
      );
      expect(missing).toBeInstanceOf(Host.PackageNotFound);

      yield* stack.destroy();
      const left = yield* Effect.all(
        {
          installed: Dev.succeedsInGuest(
            guest,
            "dpkg-query -W -f='${db:Status-Abbrev}' lighttpd | grep -q '^ii'",
          ),
          config: Dev.succeedsInGuest(guest, "[ -e /etc/lighttpd/lighttpd.conf ]"),
          running: Dev.succeedsInGuest(guest, "systemctl is-active --quiet lighttpd"),
        },
        { concurrency: "unbounded" },
      );
      expect(left).toEqual({ installed: false, config: false, running: false });
    }),
);

test.provider(
  "on Debian, a package another installed package needs stays when its resource goes",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();
      // curl needs libcurl4t64; asking for both, then dropping libcurl4t64, must keep it.
      const both = (names: ReadonlyArray<string>) =>
        Effect.forEach(names, (name) => Host.Package(name, { host: guest.address, name }), {
          concurrency: "unbounded",
        });
      yield* stack.deploy(both(["curl", "libcurl4t64"]));
      yield* stack.deploy(both(["curl"]));
      const kept = yield* Dev.inGuest(
        guest,
        "dpkg-query -W -f='${db:Status-Abbrev}' libcurl4t64 | tr -d ' '; echo; apt-mark showauto libcurl4t64",
      );
      expect(kept).toBe("ii\nlibcurl4t64");
      // Not installed on its own any more: the plan wants it back.
      const plan = yield* stack.plan(both(["curl", "libcurl4t64"]));
      expect(actions(plan)["libcurl4t64"]).toBe("create");
      yield* stack.destroy();
    }),
);

test.provider(
  "on Debian, a package already there is taken as it was found: one installed by hand stays when its resource goes, one installed as a dependency is marked by hand without apt-get and as a dependency again, one marked as a dependency since stays found",
  (stack) =>
    Effect.gen(function* () {
      const { guest } = yield* fixture;
      yield* stack.destroy();
      // curl by hand, its libcurl4t64 as its dependency; apt-get from now on leaves a mark.
      yield* Dev.inGuest(
        guest,
        `DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends curl >/dev/null
printf '#!/bin/sh\\ntouch /run/apt-get-ran\\nexec /usr/bin/apt-get "$@"\\n' > /usr/local/sbin/apt-get
chmod 755 /usr/local/sbin/apt-get`,
      );
      const packages = Effect.forEach(
        ["curl", "libcurl4t64"],
        (name) => Host.Package(name, { host: guest.address, name }),
        { concurrency: "unbounded" },
      ).pipe(adopt(true));
      yield* stack.deploy(packages);
      const taken = yield* Dev.inGuest(
        guest,
        "apt-mark showmanual curl libcurl4t64; [ -e /run/apt-get-ran ] && echo apt-get ran; true",
      );
      expect(taken).toBe("curl\nlibcurl4t64");

      // Marked as a dependency since: the deploy marks it by hand again, and it is still the one found.
      yield* Dev.inGuest(guest, "apt-mark auto curl >/dev/null");
      yield* stack.deploy(packages);
      const again = yield* Dev.inGuest(guest, "apt-mark showmanual curl");
      expect(again).toBe("curl");

      yield* stack.destroy();
      const left = yield* Dev.inGuest(
        guest,
        "apt-mark showmanual curl; apt-mark showauto libcurl4t64; dpkg-query -W -f='${db:Status-Abbrev}\\n' curl libcurl4t64 | tr -d ' '",
      );
      expect(left).toBe("curl\nlibcurl4t64\nii\nii");
      yield* Dev.inGuest(
        guest,
        "rm -f /usr/local/sbin/apt-get /run/apt-get-ran; DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq curl libcurl4t64 >/dev/null",
      );
    }),
);
