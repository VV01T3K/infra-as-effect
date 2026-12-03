// Components (docs/plan.md, "Design"): one per platform service, each what a `services/<name>/` of infra-as-script
// is. A component is a function of its props that declares its resources under its own namespace and returns what
// other components need from it.
export * from "./CrowdSec.ts";
export * from "./Target.ts";
export * from "./Traefik.ts";
