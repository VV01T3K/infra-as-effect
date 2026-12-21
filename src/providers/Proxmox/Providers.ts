import * as ProviderLayer from "alchemy/Local/ProviderLayer";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { Acl, AclProvider } from "./Acl.ts";
import { ApiToken, ApiTokenProvider } from "./ApiToken.ts";
import { LiveNode } from "./Live.ts";
import { LocalNode } from "./Local.ts";
import { LxcDns, LxcDnsProvider } from "./LxcDns.ts";
import { LxcGuest, LxcGuestProvider } from "./LxcGuest.ts";
import { LxcRestart, LxcRestartProvider } from "./LxcRestart.ts";
import { LxcSsh, LxcSshProvider } from "./LxcSsh.ts";
import { Role, RoleProvider } from "./Role.ts";
import { User, UserProvider } from "./User.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Proxmox") {}

// One node per mode, shared by both resources (module-level references, so a stack build makes each once).
const liveGuest = LxcGuestProvider.pipe(Layer.provide(LiveNode));
const liveRestart = LxcRestartProvider.pipe(Layer.provide(LiveNode));
const localGuest = LxcGuestProvider.pipe(Layer.provide(LocalNode));
const localRestart = LxcRestartProvider.pipe(Layer.provide(LocalNode));

/**
 * Registers the Proxmox providers: `alchemy deploy` calls the Proxmox VE API with the stack's `Credentials`;
 * `alchemy dev` runs guests as dev-guest containers (`LocalNodeOptions`). Role, User, Acl and ApiToken always call
 * the API.
 */
export const providers = () =>
  Layer.effect(
    Providers,
    Provider.collection([LxcGuest, LxcRestart, Role, User, Acl, ApiToken]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderLayer.dual(LxcGuest, { live: () => liveGuest, local: () => localGuest }),
        ProviderLayer.dual(LxcRestart, { live: () => liveRestart, local: () => localRestart }),
        RoleProvider,
        UserProvider,
        AclProvider,
        ApiTokenProvider,
      ),
    ),
  );

export class SshProviders extends Provider.ProviderCollection<SshProviders>()("ProxmoxSsh") {}

/**
 * Registers `LxcSsh` and `LxcDns`, which set guests up through their Proxmox machine's SSH: they take the stack's
 * `SshClient` (and `LxcSsh` its `CertificateAuthority`), which the API resources above don't need.
 */
export const sshProviders = () =>
  Layer.effect(SshProviders, Provider.collection([LxcSsh, LxcDns])).pipe(
    Layer.provide(Layer.mergeAll(LxcSshProvider, LxcDnsProvider)),
  );
