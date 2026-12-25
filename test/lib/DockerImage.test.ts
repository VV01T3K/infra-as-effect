import { expect } from "bun:test";
// `DockerImage.buildOnce` marks each hash it is asked for as used, and a build of a new hash prunes the name's hashes
// unused for a day through Docker's guards, with what each made unless a kept image shares it, and what images removed
// another way made.
import * as os from "node:os";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Str from "effect/String";
import * as DockerImage from "../../src/lib/DockerImage.ts";
import * as Process from "../../src/lib/Process.ts";
import { alpineImage, docker, imageRef } from "../fixtures/Docker.ts";
import * as Test from "../fixtures/Harness.ts";

const { test } = Test.make({ providers: Layer.empty });

const alpine = imageRef(alpineImage);

/** This run's own name: tags of other runs and checkouts are never pruned by it. */
const name = `test-prune-${Str.slice(0, 8)(SecureRandom.uuidV4Unsafe())}`;

/** Where `buildOnce` keeps its locks, and its markers of each hash's last use. */
const lockDirectory = `${os.homedir()}/.cache/infra-as-effect/locks`;
const markerDirectory = `${os.homedir()}/.cache/infra-as-effect/image-use`;

/** No other checkout's use meanwhile. */
const nothing = () => Effect.void;

/** This run's hashes. */
const hashes = Effect.map(
  docker(["image", "ls", "--filter", `reference=iae-cache/${name}:*`, "--format", "{{.Tag}}"]),
  (output) => Arr.filter(Str.split(output, "\n"), Str.isNonEmpty),
);

/** Each tag, lock and marker this run made, removed by its exact name at the end. */
const removeAll = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const left = yield* hashes;
  for (const hash of left) {
    yield* Process.exec("docker", ["image", "rm", `iae-cache/${name}:${hash}`]);
  }
  for (const directory of [lockDirectory, markerDirectory]) {
    const files = yield* fs.readDirectory(directory);
    for (const file of Arr.filter(files, Str.startsWith(`${name}-`))) {
      yield* fs.remove(`${directory}/${file}`);
    }
  }
}).pipe(Effect.ignore);

test(
  "a new hash prunes the hashes unused for a day, and what they made unless a kept image shares it",
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* Effect.addFinalizer(() => removeAll);
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "iae-prune-test-" });
    yield* fs.writeFileString(
      path.join(directory, "Dockerfile"),
      `ARG UNUSED\nFROM ${alpine}\nCOPY content /content\n`,
    );
    const removed: Array<string> = [];
    /** What a removal does besides recording its key: another checkout's use, meanwhile. */
    let meanwhile: (key: string) => Effect.Effect<void, PlatformError.PlatformError> = nothing;
    /** The keys of what the engine holds, as `list` gives them. */
    let made: ReadonlyArray<string> = [];
    const derived: DockerImage.Derived = {
      key: (layers) => layers,
      list: Effect.sync(() => made),
      remove: (key, image) =>
        Effect.sync(() => removed.push(image === undefined ? `orphan ${key}` : key)).pipe(
          Effect.andThen(Effect.suspend(() => meanwhile(key))),
        ),
    };
    /** Builds `content`, with the unused build argument `unused`: its hash, layers and image ID. */
    const build = Effect.fnUntraced(function* (content: string, unused: string) {
      const before = yield* hashes;
      yield* fs.writeFileString(path.join(directory, "content"), content);
      const image = yield* DockerImage.buildOnce({
        name,
        directory,
        buildArgs: { UNUSED: unused },
        derived,
      });
      const after = yield* hashes;
      const layers = yield* DockerImage.layers(image);
      return { image, layers, hash: Arr.difference(after, before)[0] ?? "" };
    });
    /** Marks `hash` last used `ago`. */
    const usedAgo = Effect.fnUntraced(function* (hash: string, ago: Duration.Duration) {
      const now = yield* Clock.currentTimeMillis;
      // In seconds, as `utimes` takes a number.
      const then = (now - Duration.toMillis(ago)) / 1000;
      yield* fs.utimes(`${markerDirectory}/${name}-${hash}.used`, then, then);
    });
    const unused = (hash: string) => usedAgo(hash, Duration.days(2));

    const one = yield* build("one", "");
    const two = yield* build("two", "");
    yield* unused(one.hash);
    // Markers of hashes with no tag: a build that failed a while ago, and one that is building now.
    const failed = "0000000000000000";
    const building = "1111111111111111";
    for (const hash of [failed, building]) {
      yield* fs.writeFile(`${markerDirectory}/${name}-${hash}.used`, new Uint8Array());
    }
    yield* unused(failed);
    const three = yield* build("three", "");
    // "one" is gone, with what it made; "two", used recently, stays.
    const afterThree = yield* hashes;
    expect(Arr.sort(afterThree, Str.Order)).toEqual(Arr.sort([two.hash, three.hash], Str.Order));
    expect(removed).toEqual([one.layers]);
    // The unused marker without a tag is gone; the recent one stays.
    const markers = yield* fs.readDirectory(markerDirectory);
    expect(Arr.contains(markers, `${name}-${failed}.used`)).toBe(false);
    expect(Arr.contains(markers, `${name}-${building}.used`)).toBe(true);

    // A container holds "two": Docker refuses to remove its image, so its tag stays. Its `remove` is called: the
    // fixtures' own are refused by Docker too while a container uses what they would remove.
    const holder = yield* docker([
      "container",
      "create",
      "--label",
      `infra-as-effect.test=${name}`,
      two.image,
    ]);
    yield* Effect.addFinalizer(() =>
      Effect.ignore(Process.exec("docker", ["container", "rm", "--volumes", holder])),
    );
    yield* unused(two.hash);
    const four = yield* build("four", "");
    const afterFour = yield* hashes;
    expect(afterFour).toContain(two.hash);
    expect(removed).toEqual([one.layers, two.layers]);
    yield* docker(["container", "rm", "--volumes", holder]);

    // A hash with no marker counts as used now. "three" again under another hash shares its layers: pruning the first
    // "three" leaves what they share.
    yield* fs.remove(`${markerDirectory}/${name}-${four.hash}.used`);
    yield* unused(three.hash);
    const again = yield* build("three", "again");
    const afterAgain = yield* hashes;
    expect(Arr.sort(afterAgain, Str.Order)).toEqual(Arr.sort([four.hash, again.hash], Str.Order));
    expect(removed).toEqual([one.layers, two.layers, two.layers]);
    expect(again.layers).toBe(three.layers);

    // Both unused, but while the first goes, another checkout uses the second: read again before its removal, it stays.
    yield* unused(four.hash);
    yield* unused(again.hash);
    meanwhile = (key) => {
      meanwhile = nothing;
      return usedAgo(key === four.layers ? again.hash : four.hash, Duration.zero);
    };
    const five = yield* build("five", "");
    const afterFive = yield* hashes;
    expect(afterFive).toContain(five.hash);
    expect(Arr.length(afterFive)).toBe(2);
    expect(Arr.length(removed)).toBe(4);

    // What an image made, the image removed by hand: the next build of a new hash removes it, and only that.
    made = ["gone", five.layers];
    yield* build("six", "");
    expect(Arr.drop(removed, 4)).toEqual(["orphan gone"]);

    // What can't be pruned stays for a later build: the image asked for is built all the same.
    meanwhile = () => Effect.asVoid(fs.readFile(path.join(directory, "missing")));
    const seven = yield* build("seven", "");
    expect(Arr.drop(removed, 5)).toEqual(["orphan gone"]);
    const afterSeven = yield* hashes;
    expect(afterSeven).toContain(seven.hash);
  }).pipe(Effect.scoped),
);
