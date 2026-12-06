// Rule 7 at compile time: data a component declares without its backup, or the reason it needs none, does not
// type-check. The declarations below never run; `bun run typecheck` fails if any `@ts-expect-error` finds no error.
import { expect, test } from "bun:test";
import * as Docker from "@alchemy.run/docker";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Backups from "../../src/Backups/index.ts";
import type { Target } from "../../src/Target.ts";

const { Data } = Backups;

const declarations = Effect.gen(function* () {
  const context = yield* Docker.Context("engine", { docker: "host=ssh://root@guest" });
  const target: Target = { host: "guest", context };

  // @ts-expect-error -- a volume without `backup`.
  yield* Data.volume("data", { target });
  // @ts-expect-error -- a data directory without `backup`.
  yield* Data.directory("files", { host: "guest", path: "/srv/files" });
  // @ts-expect-error -- an exemption is made with its reason.
  yield* Data.volume("cache", { target, backup: Data.exempt() });
  // @ts-expect-error -- Samba's shares are data too.
  yield* Backups.Samba("samba", {
    guest: target,
    node: "guest",
    idOffset: 100_000,
    dataset: { node: "/tank/files", guest: "/srv/files" },
    users: { owner: { uid: 1000, password: Redacted.make("secret") } },
    shares: { files: { folder: "owner", user: "owner" } },
  });
  yield* Backups.Samba("samba", {
    guest: target,
    node: "guest",
    idOffset: 100_000,
    dataset: { node: "/tank/files", guest: "/srv/files" },
    users: { owner: { uid: 1000, password: Redacted.make("secret") } },
    // @ts-expect-error -- a share names a user of `users`.
    shares: { files: { folder: "owner", user: "someone" } },
    backup: Data.exempt("kept elsewhere"),
  });

  // @ts-expect-error -- the repository says why it has no backup of its own.
  yield* Backups.Restic.Repository("repository", {
    host: "guest",
    hostKey: "ssh-ed25519 AAAA",
    writers: {},
  });

  // Declared, they compile.
  const cache = yield* Data.volume("cache", { target, backup: Data.exempt("rebuilt at start") });
  return cache.backup;
});

test("data without a backup decision does not type-check (see the @ts-expect-error lines)", () => {
  expect(Effect.isEffect(declarations)).toBe(true);
});
