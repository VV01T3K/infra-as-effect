import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";

/**
 * Whether a prop that names the resource is known already and names another one, while other inputs aren't known
 * yet. The diff can't run then, and Alchemy would take the change as an update: one that names another resource
 * would make that one and leave the old one behind. Seen here, it is a replace.
 */
export const moved = <K extends string>({
  news,
  before,
  keys,
}: {
  readonly news: unknown;
  readonly before: { readonly [key in K]: string };
  readonly keys: ReadonlyArray<K>;
}): boolean =>
  Arr.some(keys, (key) => {
    const value = Predicate.hasProperty(news, key) ? news[key] : undefined;
    return typeof value === "string" && value !== before[key];
  });
