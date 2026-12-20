// A public app's stack (test/Platform/app) deploys onto a Platform stage (here a local one) and answers through its
// proxy, with its secret from OpenBao; at a local stage, it runs on this computer's Docker with the secret from its
// environment; at any other stage without a Platform, its plan fails. Nothing reaches the lab.
import { expect } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Test from "@alchemy.run/test/Bun";
import * as Alchemy from "alchemy";
import { RemovalPolicy } from "alchemy/RemovalPolicy";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { nameLabel } from "../../src/Platform/Contract.ts";
import { docker, eventually } from "../fixtures/Docker.ts";
import * as OpenBaoStage from "../fixtures/OpenBaoServer.ts";
import App from "./app/alchemy.run.ts";
import * as LocalPlatform from "./platform.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Docker.providers(),
  state: Alchemy.localState(),
});

const onPlatform = "platform-on";
const missingPlatform = "platform-missing";
// A local stage of its own: `local` is where a person deploys the stand-in app from this checkout by hand.
const withoutPlatform = "dev_platform_test";

/** A greeting made for this run, so a page that shows it came from this run's secret. */
const greeting = (source: string) => `hello from ${source} ${Bun.randomUUIDv7()}`;
const fromOpenBao = greeting("OpenBao");
const fromEnvironment = greeting("the environment");

/**
 * Runs a deploy or destroy in this test's deploy environment: this process's, without a state bucket (local state,
 * whatever the shell says), plus `values`, as CI's job would give them. Data goes with the app (`destroy`).
 */
const locally =
  (values: Record<string, string> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(RemovalPolicy, "destroy"),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: {
            ...Record.fromEntries(
              Arr.flatMap(Record.toEntries(Bun.env), ([key, value]) =>
                value === undefined || Str.startsWith("STATE_BUCKET_")(key)
                  ? []
                  : [[key, value] as const],
              ),
            ),
            ...values,
          },
        }),
      ),
    );

const fixture = beforeAll(
  Effect.gen(function* () {
    const bao = yield* OpenBaoStage.make({
      name: "platform",
      secrets: { "apps/demo": { GREETING: Redacted.make(fromOpenBao) } },
    });
    return { bao, platform: LocalPlatform.make({ openbao: bao.address }) };
  }),
  { timeout: 120_000 },
);

afterAll(
  Effect.gen(function* () {
    const { platform } = yield* fixture;
    yield* destroy(App, { stage: onPlatform }).pipe(locally());
    yield* destroy(platform, { stage: onPlatform }).pipe(locally());
    yield* destroy(App, { stage: withoutPlatform }).pipe(locally());
    yield* destroy(App, { stage: missingPlatform }).pipe(locally());
  }),
  { timeout: 120_000 },
);

/** GETs `url`, naming `host` when given; the body, once the status is 200. */
const get = (url: string, host?: string) =>
  HttpClient.get(url, host === undefined ? {} : { headers: { host } }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.map(Str.trim),
    eventually({ within: "30 seconds" }),
  );

test(
  "on a Platform stage, the app answers through the Platform's proxy with its secret from OpenBao",
  Effect.gen(function* () {
    const { bao, platform } = yield* fixture;
    const deployed = yield* deploy(platform, { stage: onPlatform }).pipe(locally());
    const app = yield* deploy(App, { stage: onPlatform }).pipe(
      locally({ BAO_TOKEN: Redacted.value(bao.readerToken) }),
    );
    expect(app.url).toBe(`http://demo.${LocalPlatform.domain}`);
    const port = deployed.proxy["80/tcp"];
    const page = yield* get(`http://127.0.0.1:${String(port)}/`, `demo.${LocalPlatform.domain}`);
    expect(page).toBe(fromOpenBao);
    // Reached through the proxy only: nothing published on this computer.
    const published = yield* docker(["port", app.container]);
    expect(published).toBe("");

    // The app's other container: reached by its name on the Platform's network, unpublished, with its name label (the
    // lab's backups find it by), and no route.
    const resolved = yield* docker([
      "exec",
      app.container,
      "python",
      "-c",
      "import socket; print(socket.gethostbyname('demo-store'))",
    ]);
    expect(resolved).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    const storePublished = yield* docker(["port", app.store]);
    expect(storePublished).toBe("");
    const labels = yield* docker([
      "inspect",
      "--format",
      "{{json .Config.Labels}}",
      app.store,
    ]).pipe(
      Effect.flatMap(
        Schema.decodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))),
      ),
    );
    expect(labels[nameLabel]).toBe("demo-store");
    expect(Arr.filter(Record.keys(labels), Str.startsWith("traefik."))).toEqual([]);

    // Its volume goes with it: the deploy's policy is `destroy`.
    const volume = app.volumes[0]?.hostPath ?? "";
    const made = yield* docker(["volume", "ls", "--quiet", "--filter", `name=^${volume}$`]);
    expect(volume).not.toBe("");
    expect(made).toBe(volume);
    yield* destroy(App, { stage: onPlatform }).pipe(locally());
    const left = yield* docker(["volume", "ls", "--quiet", "--filter", `name=^${volume}$`]);
    expect(left).toBe("");
  }),
  { timeout: 180_000 },
);

test(
  "at a stage that is not local and has no Platform, the app's plan fails",
  Effect.gen(function* () {
    const exit = yield* deploy(App, { stage: missingPlatform }).pipe(locally(), Effect.exit);
    const failure = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "deployed";
    expect(failure).toContain(`stack 'Platform' at stage '${missingPlatform}' not found`);
  }),
  { timeout: 60_000 },
);

test(
  "at the stage local, the app runs on this computer's Docker with its secret from the environment",
  Effect.gen(function* () {
    const app = yield* deploy(App, { stage: withoutPlatform }).pipe(
      locally({ GREETING: fromEnvironment }),
    );
    expect(app.url).toStartWith("http://127.0.0.1:");
    const page = yield* get(app.url);
    expect(page).toBe(fromEnvironment);

    yield* destroy(App, { stage: withoutPlatform }).pipe(locally());
    yield* destroy(App, { stage: missingPlatform }).pipe(locally());
  }),
  { timeout: 120_000 },
);
