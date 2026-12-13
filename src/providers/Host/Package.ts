import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { SshClient } from "../../lib/Ssh/SshClient.ts";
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
  /** Installed on its own before the stack took it over: removing the resource leaves it installed, as it was. */
  found?: boolean;
}

/**
 * A package installed on a host on its own, through its package manager (apk on Alpine, apt on Debian). Removing the resource
 * uninstalls it unless another package depends on it. The host updates its packages itself; this only says which
 * are installed.
 *
 * A package installed before its first deploy is taken over only when adopted, and stays when the resource goes. One
 * installed only as another's dependency is marked as installed on its own, without fetching anything, and as a
 * dependency again when the resource goes.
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
      stables: ["name"],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const identity = output ?? olds;
        const { attributes } = yield* observe(identity.host, identity.name);
        if (attributes === undefined) return undefined;
        const ours =
          output !== undefined ||
          (previous !== undefined &&
            previous.host === attributes.host &&
            previous.name === attributes.name);
        // Not ours: someone installed it, and it stays theirs to remove even once adopted.
        if (!ours) return Unowned({ ...attributes, found: true });
        return output?.found === true ? { ...attributes, found: true } : attributes;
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
          return { action: "update", stables: ["name"] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news, output }) {
        yield* validate(news);
        const { manager, attributes } = yield* observe(news.host, news.name);
        // Already there: ours from before, or found on the host when the resource was made (adopted).
        if (attributes !== undefined) {
          return (output?.found ?? output === undefined)
            ? { ...attributes, found: true }
            : attributes;
        }
        yield* manager.install(news.name);
        const installed: PackageAttributes = {
          host: news.host,
          name: news.name,
          manager: manager.name,
        };
        // Found once, it stays found: marked as a dependency since, it was put back, not installed by the stack.
        return output?.found === true ? { ...installed, found: true } : installed;
      }),

      delete: Effect.fn(function* ({ output }) {
        if (output.found === true) return;
        const { manager, attributes } = yield* observe(output.host, output.name);
        if (attributes === undefined) return;
        yield* manager.remove(output.name);
      }),
    });
  }),
);
