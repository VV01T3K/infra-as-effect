// OpenBao.SshCa and OpenBao.SshRole: the SSH certificate authorities of docs/plan.md's "Host provider" (one SSH
// engine signs logins, another host keys) and the roles that say what each signs.
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { type Json, OpenBaoClient } from "./Client.ts";
import { InvalidOpenBaoProps, OpenBaoUnexpectedResponse, SeveralSshCas } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { changedFields, checkName, checkSeconds, makeFields } from "./Role.ts";

export interface SshCaProps {
  /** The SSH engine's path (a `SecretsMount`'s `path`). Changing it replaces the CA. */
  mount: string;
}

export interface SshCaAttributes {
  mount: string;
  /** OpenBao's ID of the CA (its issuer). */
  issuerId: string;
  /** The CA's public key, as sshd's `TrustedUserCAKeys` or a client's `@cert-authority` line names it. */
  publicKey: string;
}

/**
 * The CA of an SSH engine: an ed25519 key that OpenBao makes and never lets out. It is made only when the engine
 * has none, and never again: a new key would become the engine's default signer, and no machine trusts it
 * (infra-as-script's decisions.md; quirk 25). A CA replaced by hand is read back, not overwritten; an engine with
 * several fails the deploy.
 *
 * Removing the resource keeps the CA (removal policy `retain`): every machine trusts it. `RemovalPolicy.destroy()`
 * deletes it, and only the CA this resource knows.
 *
 * @example
 * ```typescript
 * const users = yield* OpenBao.SecretsMount("ssh-user", { path: "ssh-user", type: "ssh" });
 * const userCa = yield* OpenBao.SshCa("user-ca", { mount: users.path });
 * // userCa.publicKey goes into every machine's TrustedUserCAKeys
 * ```
 */
export interface SshCa extends Resource<
  "OpenBao.SshCa",
  SshCaProps,
  SshCaAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const SshCa = Resource<SshCa>("OpenBao.SshCa", { defaultRemovalPolicy: "retain" });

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
  /**
   * Critical options a request may ask for (`force-command`, `source-address`). Empty allows none: OpenBao reads
   * an empty list as "any", so the role is written with the name of an option no sshd knows, and a certificate
   * that asks for it is refused by every sshd.
   * @default []
   */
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
 * A signing role of an SSH engine. Each deploy reads every setting of the role and writes them all when one
 * differs: a setting removed from the props goes back to OpenBao's default (OpenBao itself would keep it), and a
 * change by hand is put back. Removing the resource deletes the role.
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

/**
 * What an empty `allowedCriticalOptions` is written as: a name no sshd knows. A certificate asking for it is
 * refused everywhere, so a request can add no option that works (infra-as-script's content.yml).
 */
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

const Issuers = Schema.Struct({
  keys: Schema.Array(Schema.String),
  key_info: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ public_key: Schema.String, is_default: Schema.optional(Schema.Boolean) }),
    ),
  ),
});

/** The name every CA is made under. */
const caName = "ca";

const Generated = Schema.Struct({ issuer_id: Schema.String, public_key: Schema.String });

export const SshCaProvider = Provider.effect(
  SshCa,
  Effect.gen(function* () {
    const bao = yield* OpenBaoClient;

    /** The engine's CA, or `undefined` if it has none. More than one fails: which one signs is unclear. */
    const observe = Effect.fnUntraced(function* (mount: string) {
      const found = yield* bao.read(
        `${mount}/issuers?list=true`,
        `listing the CAs of ${mount}`,
        Issuers,
      );
      if (found === undefined || found.keys.length === 0) return undefined;
      if (found.keys.length > 1) {
        return yield* SeveralSshCas.make({ mount, issuers: found.keys });
      }
      const issuerId = found.keys[0] ?? "";
      const info = found.key_info?.[issuerId];
      if (info === undefined) {
        return yield* OpenBaoUnexpectedResponse.make({
          operation: `listing the CAs of ${mount}`,
          path: `${mount}/issuers`,
          reason: `no public key for CA ${issuerId}`,
        });
      }
      const attributes: SshCaAttributes = {
        mount,
        issuerId,
        publicKey: Str.trim(info.public_key),
      };
      return attributes;
    });

    return SshCa.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["mount"],

      read: Effect.fn(function* ({ olds, output }) {
        const mount = output?.mount ?? olds.mount;
        const found = yield* observe(mount);
        if (found === undefined) return undefined;
        return output !== undefined ? found : Unowned(found);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const mount = yield* checkName({
          resourceType: "OpenBao.SshCa",
          prop: "mount",
          value: news.mount,
          mount: true,
        });
        if (mount !== (output?.mount ?? olds.mount)) return { action: "replace" } as const;
        const found = yield* observe(mount);
        // Missing: made by the deploy. Another key than the last deploy saw: read back, never replaced.
        if (found === undefined) return { action: "update", stables: ["mount"] } as const;
        return found.issuerId === output?.issuerId && found.publicKey === output.publicKey
          ? ({ action: "noop" } as const)
          : ({ action: "update", stables: ["mount"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const mount = yield* checkName({
          resourceType: "OpenBao.SshCa",
          prop: "mount",
          value: news.mount,
          mount: true,
        });
        const found = yield* observe(mount);
        if (found !== undefined) return found;
        yield* session.note(`making the CA of ${mount}`);
        // Only here, where the engine has no CA. Under a fixed name and not as default: a second deploy making one at
        // the same time is refused (names are unique), and the first CA of an engine becomes its default anyway.
        const made = yield* bao.write(
          `${mount}/issuers/import/${caName}`,
          `making the CA of ${mount}`,
          { generate_signing_key: true, key_type: "ssh-ed25519", set_default: false },
        );
        const generated = yield* Schema.decodeUnknownEffect(Generated)(made).pipe(
          Effect.mapError((cause) =>
            OpenBaoUnexpectedResponse.make({
              operation: `making the CA of ${mount}`,
              path: `${mount}/issuers/import/${caName}`,
              reason: cause.message,
            }),
          ),
        );
        const attributes: SshCaAttributes = {
          mount,
          issuerId: generated.issuer_id,
          publicKey: Str.trim(generated.public_key),
        };
        return attributes;
      }),

      delete: Effect.fn(function* ({ output, session }) {
        const found = yield* observe(output.mount).pipe(
          // Several CAs: none of them is deleted by guesswork.
          Effect.catchTag("SeveralSshCas", (error) =>
            session
              .note(`${output.mount} holds several CAs; kept: ${error.message}`)
              .pipe(Effect.as(undefined)),
          ),
        );
        if (found === undefined) return;
        if (found.issuerId !== output.issuerId) {
          yield* session.note(`the CA of ${output.mount} is not the one this resource made: kept`);
          return;
        }
        // By its ID: `config/ca` would delete every CA of the engine, one added since included.
        yield* bao.remove(
          `${output.mount}/issuer/${output.issuerId}`,
          `deleting the CA of ${output.mount}`,
        );
      }),
    });
  }),
);

const roleAt = (mount: string, name: string) => `${mount}/roles/${name}`;
const roleNoun = (mount: string, name: string) => `SSH role ${mount}/${name}`;

export const SshRoleProvider = Provider.effect(
  SshRole,
  Effect.gen(function* () {
    const fields = yield* makeFields;

    return SshRole.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["mount", "name"],

      read: Effect.fn(function* ({ olds, output }) {
        const { mount, name } = output ?? olds;
        const found = yield* fields.observe(roleAt(mount, name), roleNoun(mount, name));
        if (found === undefined) return undefined;
        const attributes: SshRoleAttributes = { mount, name };
        return output !== undefined ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        const want = yield* desiredRole(news);
        const before = output ?? olds;
        if (want.mount !== before.mount || want.name !== before.name) {
          return { action: "replace" } as const;
        }
        const found = yield* fields.observe(
          roleAt(want.mount, want.name),
          roleNoun(want.mount, want.name),
        );
        return found === undefined || changedFields({ want: want.body, have: found }).length > 0
          ? ({ action: "update", stables: ["mount", "name"] } as const)
          : ({ action: "noop" } as const);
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
