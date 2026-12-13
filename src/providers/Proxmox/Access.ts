// Calls to Proxmox VE's access API for Role, User, Acl and ApiToken, with the stack's credentials.
import type * as Proxmox from "@distilled.cloud/proxmox";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as HttpClient from "effect/http/HttpClient";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { ProxmoxForbidden, ProxmoxRequestFailed } from "./Errors.ts";
import { proxmoxHttpClient } from "./Http.ts";

export type Requirements = Proxmox.Credentials | HttpClient.HttpClient;

/** The access API is the cluster's: errors name it instead of a node. */
const node = "access";

/** Runs a call: a refusal becomes `ProxmoxForbidden`, any other failure `ProxmoxRequestFailed`. */
export const call: {
  (
    operation: string,
  ): <A, R>(
    effect: Effect.Effect<A, Proxmox.ProxmoxOpError, R>,
  ) => Effect.Effect<A, ProxmoxForbidden | ProxmoxRequestFailed, R | HttpClient.HttpClient>;
  <A, R>(
    effect: Effect.Effect<A, Proxmox.ProxmoxOpError, R>,
    operation: string,
  ): Effect.Effect<A, ProxmoxForbidden | ProxmoxRequestFailed, R | HttpClient.HttpClient>;
} = Function.dual(
  2,
  <A, R>(
    effect: Effect.Effect<A, Proxmox.ProxmoxOpError, R>,
    operation: string,
  ): Effect.Effect<A, ProxmoxForbidden | ProxmoxRequestFailed, R | HttpClient.HttpClient> =>
    effect.pipe(
      Effect.updateService(HttpClient.HttpClient, proxmoxHttpClient()),
      Effect.catchTag("Forbidden", (error) =>
        Effect.fail(ProxmoxForbidden.make({ node, operation, reason: Str.trim(error.message) })),
      ),
      Effect.mapError((error) =>
        Schema.is(ProxmoxForbidden)(error)
          ? error
          : ProxmoxRequestFailed.make({
              node,
              operation,
              reason: `${error.name}: ${error.message}`,
            }),
      ),
    ),
);

/** Privileges, sorted and comma-joined, as Proxmox VE stores them. */
export const privilegeList = (privileges: ReadonlyArray<string>) =>
  Arr.join(Arr.sort(Arr.dedupe(privileges), Order.String), ",");
