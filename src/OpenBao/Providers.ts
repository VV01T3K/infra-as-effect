import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { AppRole, AppRoleProvider } from "./AppRole.ts";
import { OpenBaoClient } from "./Client.ts";
import { JwtAuth, JwtAuthProvider, JwtRole, JwtRoleProvider } from "./Jwt.ts";
import { AuthMethod, AuthMethodProvider, SecretsMount, SecretsMountProvider } from "./Mount.ts";
import { Policy, PolicyProvider } from "./Policy.ts";
import { GeneratedSecret, GeneratedSecretProvider } from "./Secret.ts";
import { SshCa, SshCaProvider, SshRole, SshRoleProvider } from "./Ssh.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("OpenBao") {}

/**
 * Registers the OpenBao resource providers. They call OpenBao's API with the `Credentials` and the `HttpClient` the
 * stack provides: the same implementation for the lab's OpenBao and for a dev server (`bao server -dev`) in local
 * stages, which runs the real API.
 */
export const providers = Layer.effect(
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
      GeneratedSecretProvider,
    ),
  ),
  Layer.provide(OpenBaoClient.layer),
);

/**
 * The ACL policy a deploy's token needs for every resource here (`GeneratedSecret` reads and writes every kv-v2
 * engine's secrets), and to sign with `CertificateAuthority`'s OpenBao
 * implementation: no more. Enabling and disabling engines and auth methods needs `sudo` (OpenBao's rule for
 * `sys/mounts` and `sys/auth`).
 */
export const deployPolicy = `path "sys/mounts/*" { capabilities = ["create", "read", "update", "delete", "sudo"] }
path "sys/auth/*" { capabilities = ["create", "read", "update", "delete", "sudo"] }
path "sys/policies/acl/*" { capabilities = ["create", "read", "update", "delete"] }
path "auth/+/role/*" { capabilities = ["create", "read", "update", "delete"] }
path "auth/+/config" { capabilities = ["create", "read", "update"] }
path "+/config/ca" { capabilities = ["read"] }
path "+/issuers" { capabilities = ["list"] }
path "+/issuers/import/*" { capabilities = ["create", "update"] }
path "+/issuer/*" { capabilities = ["delete"] }
path "+/roles/*" { capabilities = ["create", "read", "update", "delete"] }
path "+/sign/*" { capabilities = ["update"] }
path "+/data/*" { capabilities = ["create", "read", "update"] }
path "+/metadata/*" { capabilities = ["delete"] }
`;
