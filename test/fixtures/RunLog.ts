// Alchemy's run log as `alchemy deploy` writes it: every record at Debug, as NDJSON, whatever the console shows
// (alchemy/Cli/GlobalLog.ts). A stack test deploys in its own process without the CLI, which writes no run log, so a
// test that must see what a deploy records runs it here.
import { lazyRunLog } from "alchemy/Cli/GlobalLog";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Owner from "../../src/lib/Owner.ts";

/**
 * Runs `effect` with the CLI's run log beside the test's own loggers. The log goes to a temporary directory of its
 * own, not the checkout's `.alchemy/log`, whose old logs the writer would prune. Returns what the effect returns and
 * the log's text.
 */
// oxlint-disable-next-line effecttsgo/missing-pipeable-signature -- named first, like a resource: (name, effect).
export const recorded = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: yield* Owner.prefix("iae-run-log"),
      });
      const file = `${name}.ndjson`;
      // The log is complete once its scope closes.
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const runLog = yield* lazyRunLog(directory, file, "project");
          const loggers = yield* Logger.CurrentLoggers;
          return yield* effect.pipe(
            Effect.provideService(Logger.CurrentLoggers, new Set([...loggers, runLog])),
            Effect.provideService(References.MinimumLogLevel, "Debug"),
          );
        }),
      );
      // The writer makes the file at the first record: none means an empty log.
      const log = yield* fs
        .readFileString(`${directory}/${file}`)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")));
      return { result, log };
    }),
  );
