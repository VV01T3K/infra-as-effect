import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { moved } from "../../lib/Moved.ts";
import { OpenBaoClient } from "./Client.ts";
import { OpenBaoUnexpectedResponse, SeveralCas } from "./Errors.ts";
import type { Providers } from "./Providers.ts";
import { checkName, checkSeconds } from "./Role.ts";

export interface PkiCaProps {
  /** The PKI engine's path (a `SecretsMount`'s `path`). Changing it replaces the CA. */
  mount: string;
  /** The name in its certificate, as a browser shows it. Used only when the CA is made. */
  commonName: string;
  /** How long it lasts, in seconds, at most the engine's `maxTtl`. Used only when the CA is made. */
  ttl: number;
}

export interface PkiCaAttributes {
  mount: string;
  /** OpenBao's ID of the CA (its issuer). */
  issuerId: string;
  /** Its certificate (PEM): what whoever checks a certificate from it trusts. */
  certificate: string;
}

/**
 * The CA of a PKI engine: a root with a P-256 key OpenBao never lets out. Made only when the engine has none, never
 * again: nothing would trust a new one. An engine with several fails the deploy. A deploy that would remove it is
 * refused (`protect`); `RemovalPolicy.destroy()` deletes it.
 *
 * @example
 * ```typescript
 * const pki = yield* OpenBao.SecretsMount("pki", { path: "pki", type: "pki", maxTtl: tenYears });
 * const ca = yield* OpenBao.PkiCa("ca", { mount: pki.path, commonName: "Lab CA", ttl: tenYears });
 * ```
 */
export interface PkiCa extends Resource<
  "OpenBao.PkiCa",
  PkiCaProps,
  PkiCaAttributes,
  never,
  Providers
> {}

export const PkiCa = Resource<PkiCa>("OpenBao.PkiCa", { defaultRemovalPolicy: "protect" });

const resourceType = "OpenBao.PkiCa";
/** The name every CA is made under. */
const caName = "ca";

const mountOf = (props: PkiCaProps) =>
  checkName({ resourceType, prop: "mount", value: props.mount, mount: true });

const Issuers = Schema.Struct({ keys: Schema.Array(Schema.String) });
const Issuer = Schema.Struct({ certificate: Schema.String });

export const PkiCaProvider = Provider.effect(
  PkiCa,
  Effect.gen(function* () {
    const bao = yield* OpenBaoClient;

    /** The engine's CA, or `undefined` if it has none. More than one fails: which one signs is unclear. */
    const observe = Effect.fnUntraced(function* (mount: string) {
      const operation = `reading the CA of ${mount}`;
      const found = yield* bao.read(`${mount}/issuers?list=true`, operation, Issuers);
      const issuerId = found?.keys[0];
      if (found === undefined || issuerId === undefined) return undefined;
      if (found.keys.length > 1) return yield* SeveralCas.make({ mount, issuers: found.keys });
      const path = `${mount}/issuer/${issuerId}`;
      const issuer = yield* bao.read(path, operation, Issuer);
      if (issuer === undefined) {
        return yield* OpenBaoUnexpectedResponse.make({
          operation,
          path,
          reason: "listed, but not there",
        });
      }
      const attributes: PkiCaAttributes = {
        mount,
        issuerId,
        certificate: `${Str.trim(issuer.certificate)}\n`,
      };
      return attributes;
    });

    return PkiCa.Provider.of({
      list: () => Effect.succeed([]),
      // No static stables: when the diff can't run (its inputs aren't known yet), Alchemy would hand `mount` on
      // without waiting, and what is written under it could go first. The diff says what is stable when it runs.

      read: Effect.fn(function* ({ olds, output }) {
        const found = yield* observe(output?.mount ?? olds.mount);
        if (found === undefined) return undefined;
        return output !== undefined ? found : Unowned(found);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        const before = { mount: output?.mount ?? olds.mount };
        if (!isResolved(news)) {
          return moved({ news, before, keys: ["mount"] })
            ? ({ action: "replace" } as const)
            : undefined;
        }
        const mount = yield* mountOf(news);
        if (mount !== before.mount) return { action: "replace" } as const;
        const found = yield* observe(mount);
        // Missing: made by the deploy. Another CA than the last deploy saw: read back, never replaced.
        return found?.issuerId === output?.issuerId && found?.certificate === output?.certificate
          ? ({ action: "noop", stables: ["mount"] } as const)
          : ({ action: "update", stables: ["mount"] } as const);
      }),

      reconcile: Effect.fn(function* ({ news, session }) {
        const mount = yield* mountOf(news);
        yield* checkSeconds({ resourceType, prop: "ttl", value: news.ttl });
        const found = yield* observe(mount);
        if (found !== undefined) return found;
        const operation = `making the CA of ${mount}`;
        const path = `${mount}/issuers/generate/root/internal`;
        yield* session.note(operation);
        // Under a fixed name: a second deploy making one at the same time is refused, as names are unique.
        yield* bao.write(path, operation, {
          issuer_name: caName,
          common_name: news.commonName,
          exclude_cn_from_sans: true,
          key_type: "ec",
          key_bits: 256,
          max_path_length: 0,
          ttl: `${news.ttl}s`,
        });
        const made = yield* observe(mount);
        if (made === undefined) {
          return yield* OpenBaoUnexpectedResponse.make({
            operation,
            path,
            reason: "nothing is there after it was made",
          });
        }
        return made;
      }),

      delete: Effect.fn(function* ({ output, session }) {
        const found = yield* observe(output.mount).pipe(
          // Several CAs: none of them is deleted by guesswork.
          Effect.catchTag("SeveralCas", (error) =>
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
        yield* bao.remove(
          `${output.mount}/issuer/${output.issuerId}`,
          `deleting the CA of ${output.mount}`,
        );
      }),
    });
  }),
);
