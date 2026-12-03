// Host.Package: a package installed on a host through its package manager.
import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { SshClient } from "../Ssh/SshClient.ts";
import { InvalidHostProps } from "./Errors.ts";
import * as PackageManager from "./PackageManager.ts";
import type { Providers } from "./Providers.ts";

export interface PackageProps {
  /** SSH destination: the host's name or address, as its `@cert-authority` line names it. */
  host: string;
  /** The package's name in the host's repositories. Changing it, or `host`, replaces the package. */
  name: string;
}

export interface PackageAttributes {
  host: string;
  name: string;
  /** The package manager that installed it. */
  manager: PackageManager.PackageManager["name"];
}

/**
 * A package installed on a host on its own, through the host's package manager (apk on Alpine). Each deploy
 * checks that it is still installed. Removing the resource uninstalls it, with the dependencies nothing else
 * needs; it stays installed if another package depends on it.
 *
 * A package installed before its first deploy belongs to someone else: the deploy fails unless the resource is
 * adopted (`adopt(true)` or `--adopt`).
 *
 * The host updates its packages itself (docs/plan.md, "Decided"); this resource only says which are installed.
 *
 * @example
 * ```typescript
 * const lighttpd = yield* Host.Package("lighttpd", { host: "web-1", name: "lighttpd" });
 * ```
 */
export interface Package extends Resource<
  "Host.Package",
  PackageProps,
  PackageAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Package = Resource<Package>("Host.Package");

/** Package names of apk and apt: no spaces, no leading dash, nothing a shell would read. */
const validName = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

const validate = (props: PackageProps) =>
  validName.test(props.name)
    ? Effect.void
    : Effect.fail(
        InvalidHostProps.make({
          resourceType: "Host.Package",
          prop: "name",
          message: `${props.name} is not a package name`,
        }),
      );

export const PackageProvider = Provider.effect(
  Package,
  Effect.gen(function* () {
    const ssh = yield* SshClient;

    /** The package as it is on the host, or `undefined` if it is not installed on its own. */
    const observe = Effect.fnUntraced(function* (host: string, name: string) {
      const manager = yield* PackageManager.detect(ssh, host);
      const installed = yield* manager.isInstalled(name);
      if (!installed) return { manager, attributes: undefined };
      const attributes: PackageAttributes = { host, name, manager: manager.name };
      return { manager, attributes };
    });

    return Package.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["host", "name"],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const identity = output ?? olds;
        const { attributes } = yield* observe(identity.host, identity.name);
        if (attributes === undefined) return undefined;
        const ours =
          output !== undefined ||
          (previous !== undefined &&
            previous.host === attributes.host &&
            previous.name === attributes.name);
        return ours ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        yield* validate(news);
        const identity = output ?? olds;
        if (identity.host !== news.host || identity.name !== news.name) {
          return { action: "replace" } as const;
        }
        const { attributes } = yield* observe(news.host, news.name);
        if (attributes === undefined || havePropsChanged(olds, news)) {
          return { action: "update", stables: ["host", "name"] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news }) {
        yield* validate(news);
        const { manager, attributes } = yield* observe(news.host, news.name);
        if (attributes !== undefined) return attributes;
        yield* manager.install(news.name);
        const installed: PackageAttributes = {
          host: news.host,
          name: news.name,
          manager: manager.name,
        };
        return installed;
      }),

      delete: Effect.fn(function* ({ output }) {
        const { manager, attributes } = yield* observe(output.host, output.name);
        if (attributes === undefined) return;
        yield* manager.remove(output.name);
      }),
    });
  }),
);
