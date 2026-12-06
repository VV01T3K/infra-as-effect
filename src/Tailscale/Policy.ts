import * as Arr from "effect/Array";
import * as Record from "effect/Record";

export interface PolicyProps {
  /** The router's tag. */
  readonly tag: string;
  /** Who may give a node the tag, and who may reach the routes: users (`name@`), groups or `autogroup:admin`. */
  readonly owners: ReadonlyArray<string>;
  /** The routes the router advertises: each is approved for nodes with the tag, and reachable by `owners`. */
  readonly routes: ReadonlyArray<string>;
  /** Approve the tag's nodes as exit nodes. */
  readonly exitNode: boolean;
}

/**
 * The tailnet policy a rebuildable router needs: its tag, routes approved without a person (`autoApprovers`), and
 * grants to reach only those routes. Tailscale's and Headscale's policy files take the same keys.
 */
export const policy = (props: PolicyProps) => ({
  tagOwners: { [props.tag]: [...props.owners] },
  autoApprovers: {
    routes: Record.fromEntries(Arr.map(props.routes, (route) => [route, [props.tag]] as const)),
    ...(props.exitNode ? { exitNode: [props.tag] } : {}),
  },
  grants: [
    { src: [...props.owners], dst: [...props.routes], ip: ["*"] },
    ...(props.exitNode ? [{ src: [...props.owners], dst: ["autogroup:internet"], ip: ["*"] }] : []),
  ],
});
