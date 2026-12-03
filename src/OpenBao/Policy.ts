// OpenBao.Policy: an ACL policy, by name.
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OpenBaoClient } from "./Client.ts";
import { InvalidOpenBaoProps } from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface PolicyProps {
  /** The policy's name, as tokens and roles list it. Changing it replaces the policy. */
  name: string;
  /** The policy in HCL, compared and written as is. */
  policy: string;
}

export interface PolicyAttributes {
  name: string;
}

/**
 * An ACL policy. Each deploy reads its text and writes it when it differs, someone's change by hand included.
 * Removing the resource deletes the policy; tokens that name it lose what it granted.
 *
 * A policy that exists before its first deploy, such as OpenBao's own `default`, is taken over only with
 * `adopt(true)` or `--adopt`; `root` cannot be changed at all.
 *
 * @example
 * ```typescript
 * const ci = yield* OpenBao.Policy("ci-deploy", {
 *   name: "ci-deploy",
 *   policy: `path "kv/data/services/*" { capabilities = ["read"] }`,
 * });
 * ```
 */
export interface Policy extends Resource<
  "OpenBao.Policy",
  PolicyProps,
  PolicyAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Policy = Resource<Policy>("OpenBao.Policy");

const resourceType = "OpenBao.Policy";

const Text = Schema.Struct({ policy: Schema.String });

const validName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const checkName = (name: string) =>
  validName.test(name) && name !== "root"
    ? Effect.succeed(name)
    : Effect.fail(
        InvalidOpenBaoProps.make({
          resourceType,
          prop: "name",
          message: `"${name}" is not a policy name this resource can manage (letters, digits, . _ -; not root)`,
        }),
      );

const at = (name: string) => `sys/policies/acl/${name}`;

export const PolicyProvider = Provider.effect(
  Policy,
  Effect.gen(function* () {
    const bao = yield* OpenBaoClient;

    /** The policy's text, or `undefined` if there is no such policy. */
    const observe = (name: string) =>
      bao.read(at(name), `reading policy ${name}`, Text).pipe(Effect.map((found) => found?.policy));

    return Policy.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["name"],

      read: Effect.fn(function* ({ olds, output }) {
        const name = output?.name ?? olds.name;
        const found = yield* observe(name);
        if (found === undefined) return undefined;
        const attributes: PolicyAttributes = { name };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const name = yield* checkName(news.name);
        if (name !== (output?.name ?? olds.name)) return { action: "replace" } as const;
        const found = yield* observe(name);
        return found === news.policy
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: ["name"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news }) {
        const name = yield* checkName(news.name);
        const found = yield* observe(name);
        if (found !== news.policy) {
          yield* bao.write(at(name), `writing policy ${name}`, { policy: news.policy }, "PUT");
        }
        const attributes: PolicyAttributes = { name };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        // OpenBao answers a delete of a missing policy as done; a refused one fails.
        yield* bao.remove(at(output.name), `deleting policy ${output.name}`);
      }),
    });
  }),
);
