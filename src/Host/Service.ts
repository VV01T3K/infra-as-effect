// Host.Service: a service on a host, enabled at boot and running, restarted when what it reads changes.
import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { quote, SshClient } from "../Ssh/SshClient.ts";
import {
  InvalidHostProps,
  ServiceNotFound,
  ServiceStartFailed,
  UnexpectedOutput,
  UnsupportedHost,
} from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface ServiceProps {
  /** SSH destination: the host's name or address, as its `@cert-authority` line names it. */
  host: string;
  /** The service's name, as its init script is named. Changing it, or `host`, replaces the resource. */
  name: string;
  /**
   * Whether it starts at boot.
   * @default true
   */
  enabled?: boolean;
  /**
   * Whether it runs now.
   * @default true
   */
  running?: boolean;
  /**
   * Values the running service depends on: the `revision` of each `Host.File` it reads. When one changes since
   * the last deploy, the deploy restarts the service; on its first deploy, or once adopted, any value restarts it.
   * A File's `revision` changes whenever its deploy writes the file, including when it puts back a file someone
   * changed on the host, so a service restarted by hand onto that change returns to the managed file. A deploy
   * that does not write a file keeps its `revision`, so that file restarts nothing. Passing them also orders the service
   * after those files.
   */
  restartOn?: ReadonlyArray<string>;
}

export interface ServiceAttributes {
  host: string;
  name: string;
  enabled: boolean;
  running: boolean;
}

/**
 * A service on a host's init system (OpenRC on Alpine): enabled in the default runlevel and running, or as
 * `enabled` and `running` say. Each deploy reads both on the host and changes what differs; it restarts the
 * service when a value in `restartOn` changed, if the service was already running. Removing the resource stops
 * the service and disables it; the init script stays, as its package installed it.
 *
 * A service enabled or running before its first deploy belongs to someone else: the deploy fails unless the
 * resource is adopted (`adopt(true)` or `--adopt`).
 *
 * @example
 * ```typescript
 * const config = yield* Host.File("lighttpd-conf", { host: "web-1", path: "/etc/lighttpd/lighttpd.conf", content });
 * const lighttpd = yield* Host.Service("lighttpd", {
 *   host: "web-1",
 *   name: "lighttpd",
 *   restartOn: [config.revision],
 * });
 * ```
 */
export interface Service extends Resource<
  "Host.Service",
  ServiceProps,
  ServiceAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Service = Resource<Service>("Host.Service");

/** Init script names: nothing a shell or a path would read. */
const validName = /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/;

/** Exit code of the observe script on a host without OpenRC. */
const noOpenRc = 101;

const validate = (props: ServiceProps) =>
  validName.test(props.name)
    ? Effect.void
    : Effect.fail(
        InvalidHostProps.make({
          resourceType: "Host.Service",
          prop: "name",
          message: `${props.name} is not a service name`,
        }),
      );

const desiredState = (props: ServiceProps) => ({
  enabled: props.enabled ?? true,
  running: props.running ?? true,
});

/**
 * Whether a value the service depends on changed since the last deploy. Without one (first deploy, adoption),
 * the running service may have read older files, so any `restartOn` counts as changed.
 */
const restartOnChanged = (olds: ServiceProps | undefined, news: ServiceProps) => {
  const now = news.restartOn ?? [];
  if (olds === undefined) return Arr.isReadonlyArrayNonEmpty(now);
  const before = olds.restartOn ?? [];
  return before.length !== now.length || Arr.some(now, (value, index) => before[index] !== value);
};

export const ServiceProvider = Provider.effect(
  Service,
  Effect.gen(function* () {
    const ssh = yield* SshClient;

    /** The service as it is on the host; `exists` is false if it has no init script. */
    const observe = Effect.fnUntraced(function* (host: string, name: string) {
      const script = Arr.join(
        [
          `n=${quote(name)}`,
          `command -v rc-service >/dev/null || exit ${noOpenRc}`,
          `rc-service --exists "$n" || { echo missing; exit 0; }`,
          `e=no; [ -e "/etc/runlevels/default/$n" ] && e=yes`,
          `r=no; rc-service --quiet "$n" status && r=yes`,
          `echo "$e $r"`,
        ],
        "\n",
      );
      const output = yield* ssh.exec(host, script);
      if (output.exitCode === noOpenRc) {
        return yield* UnsupportedHost.make({
          host,
          message: `${host} has no init system this provider drives (OpenRC)`,
        });
      }
      const state = Str.trim(output.stdout);
      if (output.exitCode !== 0) {
        return yield* UnexpectedOutput.make({ host, command: script, output: output.stderr });
      }
      if (state === "missing") return { exists: false as const };
      const match = /^(yes|no) (yes|no)$/.exec(state);
      if (match === null) {
        return yield* UnexpectedOutput.make({ host, command: script, output: output.stdout });
      }
      const attributes: ServiceAttributes = {
        host,
        name,
        enabled: match[1] === "yes",
        running: match[2] === "yes",
      };
      return { exists: true as const, attributes };
    });

    /** Starts the service, or restarts it if it runs; fails if the restart fails or it does not run afterwards. */
    const restart = Effect.fnUntraced(function* (host: string, name: string) {
      const output = yield* ssh.exec(host, `rc-service ${quote(name)} restart`);
      const after = yield* observe(host, name);
      // A failed restart can leave the old process running, with the old configuration.
      if (output.exitCode === 0 && after.exists && after.attributes.running)
        return after.attributes;
      return yield* ServiceStartFailed.make({
        host,
        serviceName: name,
        output: Str.trim(`${output.stdout}${output.stderr}`),
      });
    });

    return Service.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["host", "name"],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const identity = output ?? olds;
        const live = yield* observe(identity.host, identity.name);
        if (!live.exists) return undefined;
        const { attributes } = live;
        const ours =
          output !== undefined ||
          (previous !== undefined &&
            previous.host === attributes.host &&
            previous.name === attributes.name);
        if (ours) return attributes;
        // Present but neither enabled nor running: an init script nobody uses yet.
        if (!attributes.enabled && !attributes.running) return undefined;
        return Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        yield* validate(news);
        const identity = output ?? olds;
        if (identity.host !== news.host || identity.name !== news.name) {
          return { action: "replace" } as const;
        }
        const live = yield* observe(news.host, news.name);
        const want = desiredState(news);
        if (
          !live.exists ||
          live.attributes.enabled !== want.enabled ||
          live.attributes.running !== want.running ||
          havePropsChanged(olds, news)
        ) {
          return { action: "update", stables: ["host", "name"] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news, olds }) {
        yield* validate(news);
        const { host, name } = news;
        const live = yield* observe(host, name);
        if (!live.exists) return yield* ServiceNotFound.make({ host, serviceName: name });
        const was = live.attributes;
        const want = desiredState(news);

        if (want.enabled && !was.enabled)
          yield* ssh.run(host, `rc-update add ${quote(name)} default`);
        if (!want.enabled && was.enabled)
          yield* ssh.run(host, `rc-update del ${quote(name)} default`);

        if (want.running && (!was.running || restartOnChanged(olds, news))) {
          yield* restart(host, name);
        }
        if (!want.running && was.running) yield* ssh.run(host, `rc-service ${quote(name)} stop`);

        const attributes: ServiceAttributes = { host, name, ...want };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        const { host, name } = output;
        const live = yield* observe(host, name);
        if (!live.exists) return;
        if (live.attributes.running) yield* ssh.run(host, `rc-service ${quote(name)} stop`);
        if (live.attributes.enabled) yield* ssh.run(host, `rc-update del ${quote(name)} default`);
      }),
    });
  }),
);
