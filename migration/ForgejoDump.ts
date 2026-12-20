// One-time, for the switch-over (migration/README.md); deleted with this folder once it is done.
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Str from "effect/String";
import * as Owner from "../src/lib/Owner.ts";
import * as Process from "../src/lib/Process.ts";

/** The uid and gid Forgejo's rootless image runs as, and owns its data with. */
const forgejoUser = "1000";

/**
 * Turns infra-as-script's Forgejo backup, a `forgejo dump --type tar` (`dump`, a file here), into what the new
 * Forgejo's backup holds and its restore unpacks: `forgejo.tar` in `into`, the data volume's content (src/Git/Forgejo.ts,
 * `dataDump`), owned by Forgejo's user. The steps of infra-as-script's docs/recovery.md: the dump's `data/` as the
 * volume's top, its `repos/` as `git/repositories/`, and the database made from the dump's SQL, not from its copy of
 * the database file, which was taken while Forgejo ran. Both Forgejos keep their data at the same paths.
 */
export const convertForgejoDump = Effect.fn("Migration.convertForgejoDump")(function* (options: {
  readonly dump: string;
  readonly into: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const work = yield* fs.makeTempDirectoryScoped({
    prefix: yield* Owner.prefix("iae-forgejo-dump"),
  });
  const extracted = path.join(work, "dump");
  const volume = path.join(work, "volume");
  yield* fs.makeDirectory(extracted);
  yield* Process.run("tar", ["-C", extracted, "-xf", options.dump]);

  // The dump's data/ is APP_DATA_PATH, the volume's top: the database is in its data/.
  yield* fs.rename(path.join(extracted, "data"), volume);
  yield* fs.makeDirectory(path.join(volume, "git"), { recursive: true });
  yield* fs.rename(path.join(extracted, "repos"), path.join(volume, "git", "repositories"));
  yield* fs.makeDirectory(path.join(volume, "data", "log"), { recursive: true });
  for (const file of yield* fs.readDirectory(path.join(volume, "data"))) {
    if (Str.startsWith("gitea.db")(file)) yield* fs.remove(path.join(volume, "data", file));
  }
  const sql = yield* fs.readFileString(path.join(extracted, "forgejo-db.sql"));
  yield* Effect.sync(() => {
    const db = new Database(path.join(volume, "data", "gitea.db"), { create: true, strict: true });
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  });

  yield* fs.makeDirectory(options.into, { recursive: true });
  yield* Process.run("tar", [
    "-C",
    volume,
    `--owner=${forgejoUser}`,
    `--group=${forgejoUser}`,
    "--numeric-owner",
    "-cf",
    path.join(options.into, "forgejo.tar"),
    ".",
  ]);
}, Effect.scoped);
