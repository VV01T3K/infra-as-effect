// The lifecycle every UniFi resource shares: find the object on the router, adopt it, change what differs, refuse a
// replacement unless allowed. Each resource (Network.ts, FirewallZone.ts, ...) says how its props become the
// router's object.
//
// Finding: by the id in the state; before the first deploy by the `id` prop, else by name (a client by its MAC). An
// object found before the first deploy is someone else's until adopted (`adopt(true)` or `--adopt`): nothing is
// ever created next to an object that exists, and nothing taken over without saying so. Router objects carry no
// tags, so a lost state is found again the same way, by name, and needs adopting again.
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import {
  AmbiguousName,
  type InvalidUniFiProps,
  ReferenceNotFound,
  ReplacementRequired,
  type RouterError,
} from "./Errors.ts";
import type { Collection, Router, Stored } from "./Router.ts";

/** Props every UniFi resource takes. */
export interface ObjectProps {
  /**
   * The router's id of the object to take over (`adopt`), when its name or MAC address doesn't find it. Changing it
   * replaces the resource.
   */
  readonly id?: string;
  /**
   * Allow a change that needs a new object: the old one is deleted (for a client: its name and fixed address
   * removed). Without it such a change fails the plan.
   * @default false
   */
  readonly allowReplacement?: boolean;
}

export interface ObjectAttributes {
  /** The router's id of the object. */
  readonly id: string;
}

type Router_ = Router["Service"];

/** How one resource's props become its router object. */
export interface ObjectKind<Props extends ObjectProps, Spec, Attrs extends ObjectAttributes> {
  readonly resourceType: string;
  /** What the router calls one, for errors: `network`, `firewall zone`, ... */
  readonly noun: string;
  readonly collection: (router: Router_) => Pick<Collection<Spec>, "list" | "create" | "update">;
  /** Checks and normalises the props; fails with every problem before anything is read. */
  readonly validate: (props: Props) => Effect.Effect<Props, InvalidUniFiProps>;
  /** What finds the object besides its id: its name, or a client's MAC address. */
  readonly key: (props: Props) => string;
  readonly keyOf: (stored: Stored<Spec>) => string;
  /** What differs from the deployed object that needs a new one, one line each. */
  readonly replacements: (output: Attrs, props: Props) => ReadonlyArray<string>;
  /** Replace by deleting first: the new object would clash with the old one. */
  readonly deleteFirst: boolean;
  /** The object the props describe, with the names it refers to looked up. */
  readonly spec: (
    router: Router_,
    props: Props,
  ) => Effect.Effect<Spec, RouterError | ReferenceNotFound | AmbiguousName>;
  /** Whether the router's object is what `wanted` says; set-like lists compare in any order. */
  readonly same: (stored: Stored<Spec>, wanted: Spec) => boolean;
  readonly attributes: (stored: Stored<Spec>) => Attrs;
  /** Removes the object (a client: its name and fixed address). Never called on built-in objects. */
  readonly remove: (router: Router_, stored: Stored<Spec>) => Effect.Effect<void, RouterError>;
}

/** The one object of `items` whose key is `wanted`, if any; several are an error. */
const byKey = <Spec>(
  noun: string,
  items: ReadonlyArray<Stored<Spec>>,
  keyOf: (stored: Stored<Spec>) => string,
  wanted: string,
) => {
  const found = Arr.filter(items, (item) => keyOf(item) === wanted);
  return found.length > 1
    ? Effect.fail(
        AmbiguousName.make({ kind: noun, wanted, ids: Arr.map(found, (item) => item.id) }),
      )
    : Effect.succeed(Arr.head(found).pipe(Option.getOrUndefined));
};

/** The provider's lifecycle for a kind: read, diff, reconcile and delete on `router`. */
export const lifecycle =
  <Props extends ObjectProps, Spec, Attrs extends ObjectAttributes>(
    kind: ObjectKind<Props, Spec, Attrs>,
  ) =>
  (router: Router_) => {
    const collection = kind.collection(router);

    /**
     * The object: by the deployed id, else by the `id` prop, else by key. An `id` prop that finds nothing fails: the
     * object meant to be taken over is not there, and nothing is made in its place.
     */
    const find = Effect.fnUntraced(function* (props: Props, output: Attrs | undefined) {
      const items = yield* collection.list;
      const id = output?.id ?? props.id;
      if (id === undefined) return yield* byKey(kind.noun, items, kind.keyOf, kind.key(props));
      const found = Arr.findFirst(items, (item) => item.id === id).pipe(Option.getOrUndefined);
      if (found === undefined && output === undefined) {
        return yield* ReferenceNotFound.make({ kind: kind.noun, wanted: id, by: "id" });
      }
      return found;
    });

    const replacementLines = (output: Attrs, props: Props) => [
      ...(props.id !== undefined && props.id !== output.id
        ? [`id: ${output.id} -> ${props.id}`]
        : []),
      ...kind.replacements(output, props),
    ];

    return {
      stables: ["id"] as Array<"id">,
      list: () => Effect.succeed([] as Array<Attrs>),

      read: Effect.fn(function* ({ olds, output }: { olds: Props; output: Attrs | undefined }) {
        const props = yield* kind.validate(olds);
        // A refused list fails here: an object the key may not read is never taken for a missing one.
        const found = yield* find(props, output);
        if (found === undefined) return undefined;
        const attributes = kind.attributes(found);
        return output === undefined ? Unowned(attributes) : attributes;
      }),

      diff: Effect.fn(function* ({
        news,
        output,
      }: {
        news: Input<Props>;
        output: Attrs | undefined;
      }) {
        if (!isResolved(news)) return undefined;
        const props = yield* kind.validate(news);
        if (output !== undefined) {
          const lines = replacementLines(output, props);
          if (lines.length > 0) {
            if (props.allowReplacement !== true) {
              return yield* ReplacementRequired.make({
                resourceType: kind.resourceType,
                object: kind.key(props),
                changes: lines,
              });
            }
            // Another `id`: the object it names must be there to take over.
            if (props.id !== undefined && props.id !== output.id) {
              const items = yield* collection.list;
              if (!Arr.some(items, (item) => item.id === props.id)) {
                return yield* ReferenceNotFound.make({
                  kind: kind.noun,
                  wanted: props.id,
                  by: "id",
                });
              }
            }
            return kind.deleteFirst
              ? ({ action: "replace", deleteFirst: true } as const)
              : ({ action: "replace" } as const);
          }
        }
        const found = yield* find(props, output);
        // Gone since the last deploy: making it again gives it a new id, so it is a replacement too.
        if (found === undefined && output !== undefined) {
          // The object the `id` prop names is gone: a new one can't be it.
          if (props.id !== undefined) {
            return yield* ReferenceNotFound.make({ kind: kind.noun, wanted: props.id, by: "id" });
          }
          if (props.allowReplacement !== true) {
            return yield* ReplacementRequired.make({
              resourceType: kind.resourceType,
              object: kind.key(props),
              changes: [`${kind.noun} ${output.id} is gone from the router`],
            });
          }
          return { action: "replace" } as const;
        }
        if (found === undefined) return { action: "update" as const };
        const wanted = yield* kind.spec(router, props);
        return kind.same(found, wanted)
          ? ({ action: "noop" } as const)
          : { action: "update" as const, stables: ["id"] };
      }),

      reconcile: Effect.fn(function* ({
        news,
        olds,
        output,
        session,
      }: {
        news: Props;
        olds: Props | undefined;
        output: Attrs | undefined;
        session: { readonly note: (message: string) => Effect.Effect<void> };
      }) {
        const props = yield* kind.validate(news);
        // Ownership was settled before: by the state, or by the adoption gate (read).
        const found = yield* find(props, output);
        const wanted = yield* kind.spec(router, props);
        // An update (Alchemy passes `olds` only then) of an object gone since the plan, which kept its id: making a
        // new one would not be what was planned. Planning again shows the replacement.
        if (found === undefined && olds !== undefined && output !== undefined) {
          return yield* ReplacementRequired.make({
            resourceType: kind.resourceType,
            object: kind.key(props),
            changes: [`${kind.noun} ${output.id} is gone from the router since the plan`],
          });
        }
        if (found === undefined) {
          yield* session.note(`creating ${kind.noun} ${kind.key(props)}`);
          const created = yield* collection.create(wanted);
          return kind.attributes(created);
        }
        if (kind.same(found, wanted)) return kind.attributes(found);
        yield* session.note(`changing ${kind.noun} ${kind.key(props)}`);
        const updated = yield* collection.update(found.id, wanted);
        return kind.attributes(updated);
      }),

      delete: Effect.fn(function* ({
        olds,
        output,
        session,
      }: {
        olds: Props;
        output: Attrs;
        session: { readonly note: (message: string) => Effect.Effect<void> };
      }) {
        const items = yield* collection.list;
        const found = Arr.findFirst(items, (item) => item.id === output.id).pipe(
          Option.getOrUndefined,
        );
        if (found === undefined) return;
        if (found.system) {
          yield* session.note(`${kind.noun} ${kind.keyOf(found)} is built in: kept`);
          return;
        }
        yield* session.note(`removing ${kind.noun} ${kind.key(olds)}`);
        yield* kind.remove(router, found);
      }),
    };
  };

// ---------------------------------------------------------------------------------------------------------------
// Checks the resources share.

const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export const isIpv4 = (value: string) => ipv4.test(value);

/** A sorted copy, for lists the router keeps in no particular order. */
export const sorted = <A extends string | number>(items: ReadonlyArray<A>): ReadonlyArray<A> =>
  Arr.sort(
    items,
    Order.make<A>((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  );

/** The id of the object of `collection` named `wanted`; fails when none or several are. */
export const idByName =
  <Spec extends { readonly name: string }>(of: {
    readonly noun: string;
    readonly collection: Pick<Collection<Spec>, "list">;
  }) =>
  (wanted: string) =>
    of.collection.list.pipe(
      Effect.flatMap((items) => byKey(of.noun, items, (item) => item.name, wanted)),
      Effect.flatMap((found) =>
        found === undefined
          ? Effect.fail(ReferenceNotFound.make({ kind: of.noun, wanted }))
          : Effect.succeed(found.id),
      ),
    );
