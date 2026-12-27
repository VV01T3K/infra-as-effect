import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Order from "effect/Order";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { quote, SshClient } from "../../lib/Ssh/SshClient.ts";
import { authKey } from "./AuthKey.ts";
import { Credentials } from "./Credentials.ts";
import { InvalidTailscaleProps, NodeNotAsAsked, TailscaleCommandFailed } from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface NodeProps {
  /** SSH destination of the machine tailscaled runs on. Changing it replaces the node. */
  host: string;
  /** The node's name in the tailnet. */
  hostname: string;
  /** The tags the node logs in with, which the OAuth client of `Credentials` has to have: the node's identity is its tags, not a person. */
  tags: ReadonlyArray<string>;
  /** Routes it advertises: whole networks or single addresses (/32). */
  routes: ReadonlyArray<string>;
  /**
   * Whether it offers itself as an exit node.
   * @default false
   */
  exitNode?: boolean;
  /**
   * The control plane, when not Tailscale's. Changing it logs the node in anew.
   * @default "https://controlplane.tailscale.com"
   */
  loginServer?: string;
}

export interface NodeAttributes {
  host: string;
  /** The node's ID on the control plane: a rebuilt machine logs in as a new node. */
  nodeId: string;
  hostname: string;
  tags: ReadonlyArray<string>;
  /** As tailscaled advertises them, an exit node's `0.0.0.0/0` and `::/0` included; sorted. */
  routes: ReadonlyArray<string>;
  controlUrl: string;
}

/**
 * A machine's Tailscale node: logged in with an auth key made for that login (`authKey`), advertising `routes` with source NAT and taking no DNS
 * settings from the tailnet. Everything else in tailscaled's preferences goes back to its default at login. Removing
 * the resource logs the node out.
 *
 * A node already logged in before its first deploy is taken over only when adopted.
 */
export interface Node extends Resource<
  "Tailscale.Node",
  NodeProps,
  NodeAttributes,
  never,
  Providers
> {}

export const Node = Resource<Node>("Tailscale.Node");

const defaultControl = "https://controlplane.tailscale.com";

/** The node as tailscaled has it, and the preferences this provider sets beside the attributes. */
interface Live {
  readonly attributes: NodeAttributes;
  readonly snat: boolean;
  readonly dns: boolean;
}
const exitRoutes = ["0.0.0.0/0", "::/0"];

const Status = Schema.Struct({
  BackendState: Schema.String,
  Self: Schema.optional(
    Schema.Struct({
      ID: Schema.String,
      Tags: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optional),
    }),
  ),
});
const Prefs = Schema.Struct({
  ControlURL: Schema.String,
  Hostname: Schema.String,
  AdvertiseRoutes: Schema.String.pipe(Schema.Array, Schema.NullOr),
  NoSNAT: Schema.Boolean,
  CorpDNS: Schema.Boolean,
});
const decodeStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(Status));
const decodePrefs = Schema.decodeUnknownEffect(Schema.fromJsonString(Prefs));

const validHostname = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const validTag = /^tag:[A-Za-z0-9-]+$/;
const validRoute = /^[0-9a-f.:]+\/[0-9]{1,3}$/;

const sorted = (values: ReadonlyArray<string>) => Arr.sort(Arr.dedupe(values), Order.String);

const wantedRoutes = (props: NodeProps) =>
  sorted([...props.routes, ...(props.exitNode === true ? exitRoutes : [])]);

const validate = (props: NodeProps) => {
  const problems = [
    ...(validHostname.test(props.hostname)
      ? []
      : [["hostname", `${props.hostname} is not a DNS label`] as const]),
    ...Arr.flatMap(props.tags, (tag) =>
      validTag.test(tag) ? [] : [["tags", `${tag} is not a tag`] as const],
    ),
    ...(Arr.isReadonlyArrayNonEmpty(props.tags)
      ? []
      : [["tags", "no tag: the node would belong to the key's owner"] as const]),
    ...Arr.flatMap(props.routes, (route) =>
      validRoute.test(route) ? [] : [["routes", `${route} is not a route`] as const],
    ),
  ];
  if (!Arr.isArrayNonEmpty(problems)) return Effect.void;
  return Effect.fail(
    InvalidTailscaleProps.make({
      prop: problems[0][0],
      message: Arr.join(
        Arr.map(problems, ([, message]) => message),
        "; ",
      ),
    }),
  );
};

/** The flags both `up` and `set` take. */
const settings = (props: NodeProps) =>
  Arr.join(
    [
      `--hostname=${quote(props.hostname)}`,
      `--advertise-routes=${quote(Arr.join(sorted(props.routes), ","))}`,
      `--advertise-exit-node=${props.exitNode === true}`,
      "--snat-subnet-routes=true",
      // The machine asks the lab's DNS servers, not the tailnet's.
      "--accept-dns=false",
    ],
    " ",
  );

/** What differs from `props`, in words; empty when nothing does. */
const differences = (live: Live, props: NodeProps) => {
  const { attributes } = live;
  const routes = wantedRoutes(props);
  return [
    ...(attributes.hostname === props.hostname ? [] : ["hostname"]),
    ...(Arr.join(attributes.routes, ",") === Arr.join(routes, ",") ? [] : ["routes"]),
    ...(live.snat ? [] : ["source NAT"]),
    ...(live.dns ? ["DNS"] : []),
  ];
};

const loggedIn = (live: Live, props: NodeProps) =>
  live.attributes.nodeId !== "" &&
  live.attributes.controlUrl === (props.loginServer ?? defaultControl);

export const NodeProvider = Provider.effect(
  Node,
  Effect.gen(function* () {
    const ssh = yield* SshClient;
    const services = yield* Effect.context<Credentials | HttpClient.HttpClient>();
    const marker = "--- infra-as-effect prefs ---";

    /** The node as tailscaled has it; `nodeId` is empty while it isn't logged in. */
    const observe = Effect.fnUntraced(function* (host: string) {
      // A machine without tailscale (a rebuilt guest, before its package) has no node yet.
      const script = `command -v tailscale >/dev/null || { echo absent; exit 0; }\ntailscale status --json; echo ${quote(marker)}; tailscale debug prefs`;
      const output = yield* ssh.exec(host, script);
      if (output.exitCode === 0 && output.stdout === "absent\n") {
        const absent: Live = {
          attributes: { host, nodeId: "", hostname: "", tags: [], routes: [], controlUrl: "" },
          snat: false,
          dns: false,
        };
        return absent;
      }
      const parts = Str.split(output.stdout, `${marker}\n`);
      const failed = (detail: string) =>
        TailscaleCommandFailed.make({ host, command: "tailscale status", output: detail });
      // `status` exits 1 while logged out, and still prints the state.
      if (parts.length !== 2) return yield* failed(Str.trim(`${output.stdout}${output.stderr}`));
      const status = yield* decodeStatus(parts[0]).pipe(
        Effect.mapError((error) =>
          failed(`${error.message}: ${Str.trim(`${parts[0]}${output.stderr}`)}`),
        ),
      );
      const prefs = yield* decodePrefs(parts[1] ?? "").pipe(
        Effect.mapError((error) =>
          failed(`${error.message}: ${Str.trim(`${parts[1]}${output.stderr}`)}`),
        ),
      );
      const running = status.BackendState === "Running";
      const attributes: NodeAttributes = {
        host,
        nodeId: running ? (status.Self?.ID ?? "") : "",
        hostname: prefs.Hostname,
        tags: sorted(status.Self?.Tags ?? []),
        routes: sorted(prefs.AdvertiseRoutes ?? []),
        controlUrl: prefs.ControlURL,
      };
      const live: Live = { attributes, snat: !prefs.NoSNAT, dns: prefs.CorpDNS };
      return live;
    });

    const run = Effect.fnUntraced(function* (
      host: string,
      command: string,
      shown: string,
      options?: { readonly stdin: string },
    ) {
      const output = yield* ssh.exec(host, command, options);
      if (output.exitCode === 0) return output;
      return yield* TailscaleCommandFailed.make({
        host,
        command: shown,
        output: Str.trim(output.stderr),
      });
    });

    return Node.Provider.of({
      list: () => Effect.succeed([]),
      stables: [],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const host = (output ?? olds).host;
        const live = yield* observe(host);
        if (live.attributes.nodeId === "") return undefined;
        const ours = output !== undefined || previous?.host === host;
        return ours ? live.attributes : Unowned(live.attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        yield* validate(news);
        if ((output ?? olds).host !== news.host) return { action: "replace" } as const;
        const live = yield* observe(news.host);
        if (
          !loggedIn(live, news) ||
          Arr.isArrayNonEmpty(differences(live, news)) ||
          Arr.join(live.attributes.tags, ",") !== Arr.join(sorted(news.tags), ",") ||
          havePropsChanged(olds, news)
        ) {
          return { action: "update", stables: [] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news }) {
        yield* validate(news);
        const { host } = news;
        const live = yield* observe(host);
        const tags = sorted(news.tags);
        // Tags come with the login: other tags take a login with the key that gives them.
        const retag =
          loggedIn(live, news) && Arr.join(live.attributes.tags, ",") !== Arr.join(tags, ",");
        if (!loggedIn(live, news) || retag) {
          // --reset: every preference not named here goes back to its default.
          const login = `--reset --login-server=${quote(news.loginServer ?? defaultControl)} --auth-key="file:$key"${retag ? " --force-reauth" : ""}`;
          const key = yield* authKey(tags).pipe(Effect.provide(services));
          yield* run(
            host,
            // In memory only, readable by root, and gone with the login.
            `key=$(mktemp /run/infra-as-effect.XXXXXX) || exit 1\ntrap 'rm -f "$key"' EXIT\ncat > "$key"\ntailscale up ${login} ${settings(news)} --timeout=60s`,
            "tailscale up",
            { stdin: Redacted.value(key) },
          );
        } else if (Arr.isArrayNonEmpty(differences(live, news))) {
          yield* run(host, `tailscale set ${settings(news)}`, "tailscale set");
        }
        const after = yield* observe(host);
        const left = differences(after, news);
        if (!loggedIn(after, news) || Arr.isArrayNonEmpty(left)) {
          return yield* NodeNotAsAsked.make({
            host,
            problem: `did not take ${Arr.join(left, ", ") || "the login"}`,
          });
        }
        if (Arr.join(after.attributes.tags, ",") !== Arr.join(tags, ",")) {
          return yield* NodeNotAsAsked.make({
            host,
            problem: `has tags [${Arr.join(after.attributes.tags, ", ")}] from its auth key, not [${Arr.join(tags, ", ")}]`,
          });
        }
        return after.attributes;
      }),

      delete: Effect.fn(function* ({ output }) {
        const live = yield* observe(output.host);
        if (live.attributes.nodeId === "") return;
        yield* run(output.host, "tailscale logout", "tailscale logout");
      }),
    });
  }),
);
