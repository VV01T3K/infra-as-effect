import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import { moved } from "../../lib/Moved.ts";
import type { Json } from "./Client.ts";
import { InvalidOpenBaoProps } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { changedFields, checkName, checkSeconds, makeFields } from "./Role.ts";

export interface SshRoleProps {
  /** The SSH engine's path. Changing it replaces the role. */
  mount: string;
  /** The role's name, as `<mount>/sign/<name>` signs with it. Changing it replaces the role. */
  name: string;
  /** `user`: login certificates; `host`: host key certificates. */
  certType: "user" | "host";
  /** User names a user certificate may name; `*` for any. Empty: none, so only `defaultUser`. @default [] */
  allowedUsers?: ReadonlyArray<string>;
  /** The user a certificate names when the request names none. @default "" */
  defaultUser?: string;
  /** Host names a host certificate may name; `*` for any. @default [] */
  allowedDomains?: ReadonlyArray<string>;
  /** Whether `allowedDomains` names themselves are allowed, not only names below them. @default false */
  allowBareDomains?: boolean;
  /** Whether names below `allowedDomains` are allowed. @default false */
  allowSubdomains?: boolean;
  /** Extensions a request may ask for (`permit-pty`, …); empty for none. @default [] */
  allowedExtensions?: ReadonlyArray<string>;
  /** Extensions every certificate carries when the request asks for none. @default {} */
  defaultExtensions?: Readonly<Record<string, string>>;
  /** Critical options a request may ask for (`force-command`, `source-address`). Empty allows none. @default [] */
  allowedCriticalOptions?: ReadonlyArray<string>;
  /** Critical options every certificate carries when the request asks for none. @default {} */
  defaultCriticalOptions?: Readonly<Record<string, string>>;
  /** Whether a certificate may name no principal, which makes it valid for every user or host. @default false */
  allowEmptyPrincipals?: boolean;
  /** Lifetime of a certificate, in seconds; 0 for the engine's default. @default 0 */
  ttl?: number;
  /** Longest lifetime a request may ask for, in seconds; 0 for the engine's default. @default 0 */
  maxTtl?: number;
  /** How far before now a certificate becomes valid, in seconds, for clocks that run behind. @default 30 */
  notBeforeDuration?: number;
}

export interface SshRoleAttributes {
  mount: string;
  name: string;
}

/**
 * A signing role of an SSH engine. A setting removed from the props goes back to OpenBao's default.
 *
 * @example
 * ```typescript
 * const deploy = yield* OpenBao.SshRole("ci-deploy", {
 *   mount: users.path,
 *   name: "ci-deploy",
 *   certType: "user",
 *   allowedUsers: ["ci-deploy"],
 *   defaultUser: "ci-deploy",
 *   defaultCriticalOptions: { "source-address": "10.20.0.5/32" },
 *   ttl: 1800,
 *   maxTtl: 1800,
 * });
 * ```
 */
export interface SshRole extends Resource<
  "OpenBao.SshRole",
  SshRoleProps,
  SshRoleAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const SshRole = Resource<SshRole>("OpenBao.SshRole");

/** An empty `allowedCriticalOptions` is written as this name no sshd knows: OpenBao reads an empty list as "any". */
export const noCriticalOptions = "none";

const roleType = "OpenBao.SshRole";

/** A critical option's name, as sshd's (`force-command`) and OpenSSH's extensions (`name@domain`) are spelled. */
const validOption = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

const list = (values: ReadonlyArray<string> | undefined) => Arr.join(values ?? [], ",");

/** The role's identity and every field a write sends, or the prop that cannot be applied. */
const desiredRole = Effect.fnUntraced(function* (props: SshRoleProps) {
  const mount = yield* checkName({
    resourceType: roleType,
    prop: "mount",
    value: props.mount,
    mount: true,
  });
  const name = yield* checkName({ resourceType: roleType, prop: "name", value: props.name });
  for (const prop of ["ttl", "maxTtl", "notBeforeDuration"] as const) {
    yield* checkSeconds({ resourceType: roleType, prop, value: props[prop] });
  }
  const critical = props.allowedCriticalOptions ?? [];
  // An empty name would make the list empty again: any option.
  if (Arr.some(critical, (option) => !validOption.test(option))) {
    return yield* InvalidOpenBaoProps.make({
      resourceType: roleType,
      prop: "allowedCriticalOptions",
      message: "each option is a name (letters, digits, . _ - @)",
    });
  }
  if (Arr.contains(critical, noCriticalOptions)) {
    return yield* InvalidOpenBaoProps.make({
      resourceType: roleType,
      prop: "allowedCriticalOptions",
      message: `"${noCriticalOptions}" stands for no option at all; leave the list empty instead`,
    });
  }
  const body: Json = {
    key_type: "ca",
    allow_user_certificates: props.certType === "user",
    allow_host_certificates: props.certType === "host",
    allowed_users: list(props.allowedUsers),
    allowed_users_template: false,
    default_user: props.defaultUser ?? "",
    default_user_template: false,
    allowed_domains: list(props.allowedDomains),
    allowed_domains_template: false,
    allow_bare_domains: props.allowBareDomains ?? false,
    allow_subdomains: props.allowSubdomains ?? false,
    allowed_extensions: list(props.allowedExtensions),
    default_extensions: props.defaultExtensions ?? {},
    default_extensions_template: false,
    allowed_critical_options: critical.length === 0 ? noCriticalOptions : list(critical),
    default_critical_options: props.defaultCriticalOptions ?? {},
    allow_empty_principals: props.allowEmptyPrincipals ?? false,
    allow_user_key_ids: false,
    key_id_format: "",
    allow_commas_in_identity_templates: false,
    allow_wildcards_in_identity_templates: false,
    allowed_user_key_lengths: {},
    algorithm_signer: "default",
    issuer_ref: "default",
    ttl: props.ttl ?? 0,
    max_ttl: props.maxTtl ?? 0,
    not_before_duration: props.notBeforeDuration ?? 30,
  };
  return { mount, name, body };
});

const roleAt = (mount: string, name: string) => `${mount}/roles/${name}`;
const roleNoun = (mount: string, name: string) => `SSH role ${mount}/${name}`;

export const SshRoleProvider = Provider.effect(
  SshRole,
  Effect.gen(function* () {
    const fields = yield* makeFields;

    return SshRole.Provider.of({
      list: () => Effect.succeed([]),

      read: Effect.fn(function* ({ olds, output }) {
        const { mount, name } = output ?? olds;
        const found = yield* fields.observe(roleAt(mount, name), roleNoun(mount, name));
        if (found === undefined) return undefined;
        const attributes: SshRoleAttributes = { mount, name };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        const before = output ?? olds;
        if (!isResolved(news)) {
          return moved({ news, before, keys: ["mount", "name"] })
            ? ({ action: "replace" } as const)
            : undefined;
        }
        const want = yield* desiredRole(news);
        if (want.mount !== before.mount || want.name !== before.name) {
          return { action: "replace" } as const;
        }
        const found = yield* fields.observe(
          roleAt(want.mount, want.name),
          roleNoun(want.mount, want.name),
        );
        return found === undefined || changedFields({ want: want.body, have: found }).length > 0
          ? ({ action: "update", stables: ["mount", "name"] } as const)
          : ({ action: "noop", stables: ["mount", "name"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const want = yield* desiredRole(news);
        const path = roleAt(want.mount, want.name);
        const found = yield* fields.observe(path, roleNoun(want.mount, want.name));
        const changed =
          found === undefined ? ["(all)"] : changedFields({ want: want.body, have: found });
        if (changed.length > 0) {
          yield* session.note(
            `writing ${roleNoun(want.mount, want.name)}: ${Arr.join(changed, ", ")}`,
          );
          yield* fields.write(path, roleNoun(want.mount, want.name), want.body);
        }
        const attributes: SshRoleAttributes = { mount: want.mount, name: want.name };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        yield* fields.remove(
          roleAt(output.mount, output.name),
          roleNoun(output.mount, output.name),
        );
      }),
    });
  }),
);
