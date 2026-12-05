// Components (docs/plan.md, "Design"): one per platform service, each what a `services/<name>/` of infra-as-script
// is. A component is a function of its props that declares its resources under its own namespace and returns what
// other components need from it. Its data is declared through `Data`, each with its backup or why it needs none.
export * from "./CiLogin.ts";
export * from "./CrowdSec.ts";
export * as Data from "./Data.ts";
export * from "./Forgejo.ts";
export * from "./ForgejoRunner.ts";
export * from "./Providers.ts";
export * as Restic from "./Restic.ts";
export * from "./Samba.ts";
export * from "./Target.ts";
export * from "./Traefik.ts";
export * from "./Edge.ts";
export * from "./Cloudflared.ts";
