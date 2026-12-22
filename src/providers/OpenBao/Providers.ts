import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { AppRole, AppRoleProvider } from "./AppRole.ts";
import { AuthMethod, AuthMethodProvider } from "./AuthMethod.ts";
import { Certificate, CertificateProvider } from "./Certificate.ts";
import { OpenBaoClient } from "./Client.ts";
import { JwtAuth, JwtAuthProvider } from "./JwtAuth.ts";
import { JwtRole, JwtRoleProvider } from "./JwtRole.ts";
import { PkiCa, PkiCaProvider } from "./PkiCa.ts";
import { PkiRole, PkiRoleProvider } from "./PkiRole.ts";
import { Policy, PolicyProvider } from "./Policy.ts";
import { GeneratedSecret, GeneratedSecretProvider } from "./Secret.ts";
import { SecretsMount, SecretsMountProvider } from "./SecretsMount.ts";
import { SshCa, SshCaProvider } from "./SshCa.ts";
import { SshRole, SshRoleProvider } from "./SshRole.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("OpenBao") {}

/** Registers the OpenBao providers. They call OpenBao with the stack's `Credentials` and `HttpClient`. */
export const providers = () =>
  Layer.effect(
    Providers,
    Provider.collection([
      SecretsMount,
      AuthMethod,
      Policy,
      AppRole,
      JwtAuth,
      JwtRole,
      SshCa,
      SshRole,
      PkiCa,
      PkiRole,
      Certificate,
      GeneratedSecret,
    ]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        SecretsMountProvider,
        AuthMethodProvider,
        PolicyProvider,
        AppRoleProvider,
        JwtAuthProvider,
        JwtRoleProvider,
        SshCaProvider,
        SshRoleProvider,
        PkiCaProvider,
        PkiRoleProvider,
        CertificateProvider,
        GeneratedSecretProvider,
      ),
    ),
    Layer.provide(OpenBaoClient.layer),
  );

/**
 * The ACL policy a deploy's token needs for every resource here and for `CertificateAuthority`'s signing, no more.
 * `sys/mounts` and `sys/auth` need `sudo`.
 */
export const deployPolicy = `path "sys/mounts/*" { capabilities = ["create", "read", "update", "delete", "sudo"] }
path "sys/auth/*" { capabilities = ["create", "read", "update", "delete", "sudo"] }
path "sys/policies/acl/*" { capabilities = ["create", "read", "update", "delete"] }
path "auth/+/role/*" { capabilities = ["create", "read", "update", "delete"] }
path "auth/+/config" { capabilities = ["create", "read", "update"] }
path "+/config/ca" { capabilities = ["read"] }
path "+/issuers" { capabilities = ["list"] }
path "+/issuers/import/*" { capabilities = ["create", "update"] }
path "+/issuers/generate/root/internal" { capabilities = ["create", "update"] }
path "+/issuer/*" { capabilities = ["read", "delete"] }
path "+/roles/*" { capabilities = ["create", "read", "update", "delete"] }
path "+/sign/*" { capabilities = ["update"] }
path "+/issue/*" { capabilities = ["update"] }
path "+/data/*" { capabilities = ["create", "read", "update"] }
path "+/metadata/*" { capabilities = ["delete"] }
`;
