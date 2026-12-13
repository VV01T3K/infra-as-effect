/* oxlint-disable effecttsgo/global-fetch -- this is the `fetch` FetchHttpClient calls, wrapping the global one. */
// The check stage's guests from this computer: they sit behind the VM's user network, which this computer reaches only
// through the stage's port forwards (`CheckStage.forward`). A `fetch` for `FetchHttpClient.Fetch` sends a request
// for a guest's address and port to its forward instead, and checks a certificate against the guest's own name, so
// providers call the guests by the addresses the lab gives them.
import * as tls from "node:tls";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import type { CheckStage, CheckStageError } from "./ProxmoxVe.ts";

/** Where this computer reaches each `<address>:<port>` of a guest: `<host>:<port>` of its forward. */
export type Forwards = Readonly<Record<string, string>>;

/** Forwards each guest port of `ports` (`<address>:<port>`), TCP. */
export const forwards = ({
  stage,
  ports,
}: {
  readonly stage: Pick<CheckStage, "forward">;
  readonly ports: ReadonlyArray<readonly [address: string, port: number]>;
}): Effect.Effect<Forwards, CheckStageError> =>
  Effect.forEach(
    ports,
    ([address, port]) =>
      stage.forward(address, port).pipe(Effect.map((to) => [`${address}:${port}`, to] as const)),
    { concurrency: 1 },
  ).pipe(Effect.map(Record.fromEntries));

const defaultPort = (url: URL) => (url.protocol === "https:" ? "443" : "80");

/** `fetch`, with requests for a forwarded guest port sent to its forward. */
export const guestFetch = (table: Forwards): typeof globalThis.fetch => {
  const send = (input: string | URL | Request, init?: BunFetchRequestInit) => {
    if (input instanceof Request) return globalThis.fetch(input, init);
    const url = new URL(input);
    const to = table[`${url.hostname}:${url.port === "" ? defaultPort(url) : url.port}`];
    if (to === undefined) return globalThis.fetch(input, init);
    const [host, port = ""] = Str.split(to, ":");
    const original = url.hostname;
    const forwarded = new URL(url);
    forwarded.hostname = host;
    forwarded.port = port;
    const given = init?.tls;
    // The certificate names the guest, not the forward: checked against the guest's name.
    const checkServerIdentity = (_host: string, certificate: tls.PeerCertificate) =>
      given?.checkServerIdentity === undefined
        ? tls.checkServerIdentity(original, certificate)
        : given.checkServerIdentity(original, certificate);
    return globalThis.fetch(forwarded, { ...init, tls: { ...given, checkServerIdentity } });
  };
  return Object.assign(send, { preconnect: globalThis.fetch.preconnect });
};
