// Traefik's settings as the lab has them and no stage does: ACME through Cloudflare's DNS, and no tunnel in front.
import { expect } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Inventory from "../../src/Inventory.ts";
import * as Proxy from "../../src/Proxy/index.ts";
import * as Test from "../fixtures/Harness.ts";

const { test } = Test.make({ providers: Layer.empty });

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

test(
  "without a tunnel no one's forwarded headers count, and Cloudflare's token is in no settings",
  Effect.gen(function* () {
    const rendered = yield* Proxy.render({
      inventory: Inventory.make({
        domains: { public: "example.test", lan: "lab.example.test" },
        hosts: { apps: { address: "10.99.0.20" } },
        backends: { web: { host: "apps", port: 8080 } },
        routes: { app: { backend: "web", exposure: "public" } },
      }),
      acme: {
        server: "https://acme.example.test/directory",
        dns: { provider: "cloudflare", apiToken: Redacted.make("the-token") },
      },
      bouncer: {
        network: "crowdsec",
        lapi: "crowdsec:8080",
        key: Redacted.make("the-key"),
        decisionCacheSeconds: 60,
      },
    });
    const settings = yield* decodeJson(rendered.static);
    expect(settings).toHaveProperty("entryPoints.websecure.address", ":443");
    expect(settings).not.toHaveProperty("entryPoints.websecure.forwardedHeaders");
    expect(settings).toHaveProperty("certificatesResolvers.acme.acme", {
      caServer: "https://acme.example.test/directory",
      storage: "/acme/acme.json",
      dnsChallenge: { provider: "cloudflare", resolvers: ["1.1.1.1:53", "1.0.0.1:53"] },
    });
    // The bouncer trusts anyone's header when its list is empty.
    const routes = yield* decodeJson(rendered.routes);
    for (const exposure of ["public", "lan"]) {
      const bouncer = `http.middlewares.crowdsec-${exposure}.plugin.crowdsec`;
      expect(routes).toHaveProperty(`${bouncer}.forwardedHeadersTrustedIPs`, ["127.0.0.1/32"]);
      expect(routes).not.toHaveProperty(`${bouncer}.forwardedHeadersCustomName`);
    }
    expect(`${rendered.static}${rendered.routes}`).not.toMatch(/the-token|the-key/);
  }),
);
