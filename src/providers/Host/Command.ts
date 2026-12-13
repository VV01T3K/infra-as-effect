import { Unowned } from "alchemy/AdoptPolicy";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { SshClient } from "../../lib/Ssh/SshClient.ts";
import { CommandCheckFailed, UnexpectedOutput } from "./Errors.ts";
import type { Providers } from "./Providers.ts";

export interface CommandProps {
  /** SSH destination: the host's name or address, as its `@cert-authority` line names it. */
  host: string;
  /** Shell script that brings about the state. Runs only while `check` fails. */
  run: string;
  /**
   * Shell script that exits 0 when the state holds and 1 when it does not; any other exit is an error. Changing it
   * replaces the resource: the old `undo` runs, then `run`.
   */
  check: string;
  /** Shell script that removes the state; runs when the resource is removed, if `check` passes. */
  undo: string;
}

export interface CommandAttributes {
  host: string;
  /**
   * Changes each time a deploy brings the state about: when it runs `run` (also to bring back state changed on the
   * host), finishes a deploy cut short, or the props change; never when nothing is to do. For a container or service
   * that reads what `run` made only when it starts: a label, or `restartOn`.
   */
  revision: string;
}

/**
 * A shell command, for state that `Host.File`, `Host.Package` and `Host.Service` don't describe; prefer them.
 * Each deploy runs `check` on the host and runs `run` only if it fails, then `check` again, which must pass.
 * Removing the resource runs `undo` if `check` passes, then `check`, which must fail.
 *
 * State that already holds before the first deploy is taken over only when adopted.
 *
 * @example
 * ```typescript
 * yield* Host.Command("forwarding", {
 *   host: "router-1",
 *   run: "sysctl -w net.ipv4.ip_forward=1",
 *   check: `[ "$(sysctl -n net.ipv4.ip_forward)" = 1 ]`,
 *   undo: "sysctl -w net.ipv4.ip_forward=0",
 * });
 * ```
 */
export interface Command extends Resource<
  "Host.Command",
  CommandProps,
  CommandAttributes,
  never,
  Providers
> {}

// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- an Alchemy resource constructor: (id, props) only.
export const Command = Resource<Command>("Host.Command");

/** A value no earlier run of any command produced. */
const newRevision = Effect.sync(() => Bun.randomUUIDv7());

export const CommandProvider = Provider.effect(
  Command,
  Effect.gen(function* () {
    const ssh = yield* SshClient;

    /** Whether the state holds on `host`. */
    const holds = Effect.fnUntraced(function* (host: string, check: string) {
      const output = yield* ssh.exec(host, check);
      if (output.exitCode === 0) return true;
      if (output.exitCode === 1) return false;
      return yield* UnexpectedOutput.make({
        host,
        command: check,
        output: `exited ${output.exitCode}: ${output.stderr}`,
      });
    });

    return Command.Provider.of({
      list: () => Effect.succeed([]),

      read: Effect.fn(function* ({ olds, output, previous }) {
        const host = output?.host ?? olds.host;
        if (!(yield* holds(host, olds.check))) return undefined;
        const attributes: CommandAttributes = {
          host,
          revision: output === undefined ? yield* newRevision : output.revision,
        };
        const ours = output !== undefined || previous?.host === host;
        return ours ? attributes : Unowned(attributes);
      }),

      diff: Effect.fn(function* ({ olds, news, output }) {
        if (!isResolved(news)) return undefined;
        if ((output?.host ?? olds.host) !== news.host) return { action: "replace" } as const;
        // Another check is other state: undo the old before bringing about the new, which may overlap it.
        if (olds.check !== news.check) return { action: "replace", deleteFirst: true } as const;
        // Stored before commands had a revision: an update gives it one, once.
        const stored: { readonly revision?: string } | undefined = output;
        if (stored !== undefined && stored.revision === undefined) {
          return { action: "update", stables: [] } as const;
        }
        if (!(yield* holds(news.host, news.check)) || havePropsChanged(olds, news)) {
          return { action: "update", stables: [] } as const;
        }
        return { action: "noop" } as const;
      }),

      // A new revision each time, also when the check already holds: a deploy cut short after `run` (the check after
      // it failing to answer) is finished by one that finds the check holding, and what reads the state must still
      // start anew. A deploy with nothing to do plans no update and never gets here.
      reconcile: Effect.fn(function* ({ news }) {
        if (!(yield* holds(news.host, news.check))) {
          yield* ssh.run(news.host, news.run);
          if (!(yield* holds(news.host, news.check))) {
            return yield* CommandCheckFailed.make({
              host: news.host,
              check: news.check,
              after: "run",
            });
          }
        }
        const attributes: CommandAttributes = { host: news.host, revision: yield* newRevision };
        return attributes;
      }),

      delete: Effect.fn(function* ({ olds, output }) {
        if (!(yield* holds(output.host, olds.check))) return;
        yield* ssh.run(output.host, olds.undo);
        const undone = !(yield* holds(output.host, olds.check));
        yield* undone
          ? Effect.void
          : Effect.fail(
              CommandCheckFailed.make({ host: output.host, check: olds.check, after: "undo" }),
            );
      }),
    });
  }),
);
