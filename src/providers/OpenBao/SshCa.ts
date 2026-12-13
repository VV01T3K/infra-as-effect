import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { moved } from "../../lib/Moved.ts";
import { OpenBaoClient } from "./Client.ts";
import { OpenBaoUnexpectedResponse, SeveralSshCas } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { checkName } from "./Role.ts";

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
 * The CA of an SSH engine: an ed25519 key OpenBao never lets out. Made only when the engine has none, never again: a
 * new key would become the default signer, which no machine trusts. An engine with several fails the deploy.
 * Removing the resource keeps the CA (`retain`): every machine trusts it. `RemovalPolicy.destroy()` deletes it.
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
      // No static stables: when the diff can't run (its inputs aren't known yet), Alchemy would hand `mount` on
      // without waiting, and what is written under it could go first. The diff says what is stable when it runs.

      read: Effect.fn(function* ({ olds, output }) {
        const mount = output?.mount ?? olds.mount;
        const found = yield* observe(mount);
        if (found === undefined) return undefined;
        return output !== undefined ? found : Unowned(found);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        const before = { mount: output?.mount ?? olds.mount };
        if (!isResolved(news)) {
          return moved({ news, before: before, keys: ["mount"] })
            ? ({ action: "replace" } as const)
            : undefined;
        }
        const mount = yield* checkName({
          resourceType: "OpenBao.SshCa",
          prop: "mount",
          value: news.mount,
          mount: true,
        });
        if (mount !== before.mount) return { action: "replace" } as const;
        const found = yield* observe(mount);
        // Missing: made by the deploy. Another key than the last deploy saw: read back, never replaced.
        if (found === undefined) return { action: "update", stables: ["mount"] } as const;
        return found.issuerId === output?.issuerId && found.publicKey === output.publicKey
          ? ({ action: "noop", stables: ["mount"] } as const)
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
