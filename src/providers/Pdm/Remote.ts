import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { quote, SshClient } from "../../lib/Ssh/SshClient.ts";
import { InvalidPdmProps, PdmCommandFailed } from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface RemoteNode {
  /** The node's address or name, as PDM reaches its API (port 8006). */
  address: string;
  /** SHA-256 of the certificate its API shows, colon-separated hex: PDM trusts that certificate alone. */
  fingerprint: string;
}

export interface RemoteProps {
  /** SSH destination of PDM's machine. */
  host: string;
  /** The remote's name in PDM. Changing it, or `host`, replaces the remote. */
  id: string;
  /** One node, or each node of a cluster. */
  nodes: ReadonlyArray<RemoteNode>;
  /** The API token PDM logs in with, `user@realm!name`. */
  authid: string;
  /** That token's secret. */
  token: Redacted.Redacted;
}

export interface RemoteAttributes {
  host: string;
  id: string;
  /** As PDM lists them: `<address>,fingerprint=<fingerprint>`. */
  nodes: ReadonlyArray<string>;
  authid: string;
  /** SHA-256 of the token's secret PDM holds, in hex: a changed token shows as a change. */
  tokenSha256: string;
}

/**
 * A Proxmox VE remote in Proxmox Datacenter Manager, set through PDM's admin command on its machine. Adding one
 * doesn't need the remote to answer. Removing the resource removes the remote from PDM.
 *
 * A remote that exists before its first deploy is taken over only when adopted.
 *
 * @example
 * ```typescript
 * yield* Pdm.Remote("torus", {
 *   host: "pdm",
 *   id: "torus",
 *   nodes: [{ address: "10.1.0.30", fingerprint }],
 *   authid: "pdm@pve!pdm",
 *   token: token.secret,
 * });
 * ```
 */
export interface Remote extends Resource<
  "Pdm.Remote",
  RemoteProps,
  RemoteAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Remote = Resource<Remote>("Pdm.Remote");

const admin = "proxmox-datacenter-manager-admin";
const shadow = "/etc/proxmox-datacenter-manager/remotes.shadow";

const validId = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const validFingerprint = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const validAuthid = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const validAddress = /^[A-Za-z0-9.:[\]-]+$/;

const Listed = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    authid: Schema.String,
    nodes: Schema.Array(Schema.String),
  }),
);
const decodeListed = Schema.decodeUnknownEffect(Schema.fromJsonString(Listed));

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const nodeEntry = (node: RemoteNode) =>
  `${node.address},fingerprint=${Str.toUpperCase(node.fingerprint)}`;

const validate = (props: RemoteProps) => {
  const problems = [
    ...(validId.test(props.id) ? [] : [["id", `${props.id} is not a remote name`] as const]),
    ...(validAuthid.test(props.authid)
      ? []
      : [["authid", `${props.authid} is not user@realm!token`] as const]),
    ...(Arr.isReadonlyArrayNonEmpty(props.nodes) ? [] : [["nodes", "no node"] as const]),
    ...Arr.flatMap(props.nodes, (node) => [
      ...(validAddress.test(node.address)
        ? []
        : [["nodes", `${node.address} is not an address`] as const]),
      ...(validFingerprint.test(Str.toUpperCase(node.fingerprint))
        ? []
        : [["nodes", `${node.fingerprint} is not a SHA-256 fingerprint`] as const]),
    ]),
  ];
  if (!Arr.isArrayNonEmpty(problems)) return Effect.void;
  return Effect.fail(
    InvalidPdmProps.make({
      prop: problems[0][0],
      message: Arr.join(
        Arr.map(problems, ([, message]) => message),
        "; ",
      ),
    }),
  );
};

const desired = (props: RemoteProps): RemoteAttributes => ({
  host: props.host,
  id: props.id,
  nodes: Arr.map(props.nodes, nodeEntry),
  authid: props.authid,
  tokenSha256: props.token.pipe(Redacted.value, sha256),
});

const same = (a: RemoteAttributes, b: RemoteAttributes) =>
  a.authid === b.authid &&
  a.tokenSha256 === b.tokenSha256 &&
  a.nodes.length === b.nodes.length &&
  Arr.every(a.nodes, (node, index) => b.nodes[index] === node);

export const RemoteProvider = Provider.effect(
  Remote,
  Effect.gen(function* () {
    const ssh = yield* SshClient;

    /** The remote as PDM has it, or `undefined`. */
    const observe = Effect.fnUntraced(function* (host: string, id: string) {
      // The token's secret never leaves the machine: only its hash does.
      const script = Arr.join(
        [
          `${admin} remote list --output-format json || exit`,
          "echo",
          `{ [ -e ${shadow} ] && awk -v id=${quote(id)} '/^[a-z]+: / { cur = $2 } cur == id && $1 == "token" { sub(/^[ \\t]*token[ \\t]+/, ""); printf "%s", $0 }' ${shadow}; } | sha256sum | cut -d' ' -f1`,
        ],
        "\n",
      );
      const output = yield* ssh.exec(host, script);
      const lines = Arr.filter(Str.split(output.stdout, "\n"), Str.isNonEmpty);
      if (output.exitCode !== 0 || lines.length !== 2) {
        return yield* PdmCommandFailed.make({
          host,
          command: `${admin} remote list`,
          output: Str.trim(`${output.stdout}${output.stderr}`),
        });
      }
      const listed = yield* decodeListed(lines[0] ?? "").pipe(
        Effect.mapError((error) =>
          PdmCommandFailed.make({ host, command: `${admin} remote list`, output: error.message }),
        ),
      );
      const remote = Option.getOrUndefined(Arr.findFirst(listed, (entry) => entry.id === id));
      if (remote === undefined) return undefined;
      const attributes: RemoteAttributes = {
        host,
        id,
        nodes: remote.nodes,
        authid: remote.authid,
        tokenSha256: lines[1] ?? "",
      };
      return attributes;
    });

    const run = Effect.fnUntraced(function* (
      host: string,
      command: string,
      shown: string,
      stdin?: string,
    ) {
      const output = yield* ssh.exec(host, command, stdin === undefined ? {} : { stdin });
      if (output.exitCode === 0) return output;
      return yield* PdmCommandFailed.make({
        host,
        command: shown,
        output: Str.trim(output.stderr),
      });
    });

    return Remote.Provider.of({
      list: () => Effect.succeed([]),
      stables: ["id"],

      read: Effect.fn(function* ({ olds, output, previous }) {
        const identity = output ?? olds;
        const live = yield* observe(identity.host, identity.id);
        if (live === undefined) return undefined;
        const ours =
          output !== undefined ||
          (previous !== undefined && previous.host === live.host && previous.id === live.id);
        return ours ? live : Unowned(live);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        yield* validate(news);
        const identity = output ?? olds;
        if (identity.host !== news.host || identity.id !== news.id) {
          return { action: "replace" } as const;
        }
        const live = yield* observe(news.host, news.id);
        if (live === undefined || !same(live, desired(news)) || havePropsChanged(olds, news)) {
          return { action: "update", stables: ["id"] } as const;
        }
        return { action: "noop" } as const;
      }),

      reconcile: Effect.fn(function* ({ news }) {
        yield* validate(news);
        const want = desired(news);
        const live = yield* observe(news.host, news.id);
        if (live !== undefined && same(live, want)) return live;
        // The token's secret reaches PDM's machine on stdin, never this machine's command lines; there it is an
        // argument of the admin command, the only way PDM's CLI takes it.
        const nodes = Arr.join(
          Arr.map(want.nodes, (node) => `--nodes ${quote(node)}`),
          " ",
        );
        const common = `${nodes} --authid ${quote(news.authid)} --token "$token"`;
        const verb =
          live === undefined
            ? `remote add --type pve --id ${quote(news.id)}`
            : `remote update ${quote(news.id)}`;
        // Adding tries the remote once; one that doesn't answer is still added.
        yield* run(
          news.host,
          `IFS= read -r token && ${admin} ${verb} ${common} >/dev/null`,
          `${admin} ${verb}`,
          `${Redacted.value(news.token)}\n`,
        );
        const after = yield* observe(news.host, news.id);
        if (after === undefined || !same(after, want)) {
          return yield* PdmCommandFailed.make({
            host: news.host,
            command: `${admin} ${verb}`,
            output: `the remote is not as asked after it (nodes: ${Arr.join(after?.nodes ?? [], " ")})`,
          });
        }
        return after;
      }),

      delete: Effect.fn(function* ({ output }) {
        const live = yield* observe(output.host, output.id);
        if (live === undefined) return;
        yield* run(
          output.host,
          `${admin} remote remove ${quote(output.id)}`,
          `${admin} remote remove`,
        );
      }),
    });
  }),
);
