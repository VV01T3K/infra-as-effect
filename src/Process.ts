// Run a program on this computer and get its output.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

export class CommandError extends Schema.TaggedError<
  CommandError,
  { readonly brand: unique symbol }
>()("CommandError", {
  command: Schema.String,
  exitCode: Schema.optional(Schema.Int),
  stderr: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const status = this.exitCode === undefined ? "could not run" : `exited ${this.exitCode}`;
    return `${this.command} ${status}: ${Str.trim(this.stderr)}`;
  }
}

export interface Output {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `command` and returns its exit code and output, whatever the exit code. */
export const exec = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly stdin?: string },
): Effect.fn.Return<Output, CommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdin =
    options?.stdin === undefined ? "ignore" : Stream.make(new TextEncoder().encode(options.stdin));
  const failed = (cause: unknown) => CommandError.make({ command, stderr: "", cause });
  return yield* Effect.gen(function* () {
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { stdin }));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
        handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
        handle.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { exitCode, stdout, stderr };
  }).pipe(Effect.scoped, Effect.mapError(failed));
});

/** Runs `command` and returns its standard output; fails with its standard error if it exits non-zero. */
export const run = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly stdin?: string },
): Effect.fn.Return<string, CommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const output = yield* exec(command, args, options);
  if (output.exitCode !== 0) {
    return yield* CommandError.make({
      command: Arr.join([command, ...args], " "),
      exitCode: output.exitCode,
      stderr: output.stderr,
    });
  }
  return output.stdout;
});
