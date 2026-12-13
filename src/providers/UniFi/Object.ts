// The lifecycle every UniFi resource shares. Router objects carry no tags, so an object found by name (or a client by
// MAC) before the first deploy, or after a lost state, is someone else's until adopted.
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import type { Input } from "alchemy/Input";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import {
  AmbiguousName,
  type InvalidUniFiProps,
  NotTakenOver,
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
  /**
   * The same, from props not all known yet (another resource's output still to come): only from those known. Without
   * it, a change that needs a new object would be planned as an update of the old one.
   */
  readonly knownReplacements: (output: Attrs, news: unknown) => ReadonlyArray<string>;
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

/** The line for an `id` prop that names another object than the deployed one. */
const idLine = (output: ObjectAttributes, id: unknown) =>
  typeof id === "string" && id !== output.id ? [`id: ${output.id} -> ${id}`] : [];

/** The provider's lifecycle for a kind: read, diff, reconcile and delete on `router`. */
export const lifecycle =
  <Props extends ObjectProps, Spec, Attrs extends ObjectAttributes>(
    kind: ObjectKind<Props, Spec, Attrs>,
  ) =>
  (router: Router_) => {
    const collection = kind.collection(router);

    /** What makes `props` another object than the deployed one, one line each: a new `id`, or the kind's own. */
    const identity = (output: Attrs, props: Props) => [
      ...idLine(output, props.id),
      ...kind.replacements(output, props),
    ];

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

    /** The diff for a change that needs a new object: refused unless allowed, and a new `id` must find one. */
    const replacement = Effect.fnUntraced(function* (
      object: string,
      lines: ReadonlyArray<string>,
      allowReplacement: unknown,
      newId: string | undefined,
    ) {
      if (allowReplacement !== true) {
        return yield* ReplacementRequired.make({
          resourceType: kind.resourceType,
          object,
          changes: lines,
        });
      }
      // Another `id`: the object it names must be there to take over.
      if (newId !== undefined) {
        const items = yield* collection.list;
        if (!Arr.some(items, (item) => item.id === newId)) {
          return yield* ReferenceNotFound.make({ kind: kind.noun, wanted: newId, by: "id" });
        }
      }
      return kind.deleteFirst
        ? ({ action: "replace", deleteFirst: true } as const)
        : ({ action: "replace" } as const);
    });

    /** The diff for a deployed object gone from the router: a new one gets a new id, so it is a replacement too. */
    const gone = Effect.fnUntraced(function* (
      object: string,
      output: Attrs,
      id: unknown,
      allowReplacement: unknown,
    ) {
      // The object the `id` prop names is gone: a new one can't be it.
      if (typeof id === "string") {
        return yield* ReferenceNotFound.make({ kind: kind.noun, wanted: id, by: "id" });
      }
      if (allowReplacement !== true) {
        return yield* ReplacementRequired.make({
          resourceType: kind.resourceType,
          object,
          changes: [`${kind.noun} ${output.id} is gone from the router`],
        });
      }
      return { action: "replace" } as const;
    });

    return {
      stables: ["id"] as Array<"id">,
      list: () => Effect.succeed([] as Array<Attrs>),

      read: Effect.fn(function* ({
        olds,
        output,
        previous,
      }: {
        olds: Props;
        output: Attrs | undefined;
        previous?: Attrs | undefined;
      }) {
        const props = yield* kind.validate(olds);
        // A refused list fails here: an object the key may not read is never taken for a missing one.
        const found = yield* find(props, output);
        // A replacement's target (`previous`: the object it replaces), checked before the old object is removed.
        if (previous !== undefined) {
          // What it refers to must be there: a missing network fails now, not after the old object is gone.
          yield* kind.spec(router, props);
          // Alchemy drops what this check finds when the old object goes first, so the new one can't be taken over:
          // refused before anything changes.
          if (kind.deleteFirst && found !== undefined && identity(previous, props).length > 0) {
            return yield* NotTakenOver.make({
              resourceType: kind.resourceType,
              object: kind.key(props),
              id: found.id,
              replacing: true,
            });
          }
        }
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
        if (!isResolved(news)) {
          // Some props wait for another resource's output: what the known ones and the router already say about
          // replacing. What is known only while deploying, `reconcile` checks.
          if (output === undefined) return undefined;
          const id = Predicate.hasProperty(news, "id") ? news.id : undefined;
          const allow = Predicate.hasProperty(news, "allowReplacement")
            ? news.allowReplacement
            : undefined;
          const lines = [...idLine(output, id), ...kind.knownReplacements(output, news)];
          if (Arr.isArrayNonEmpty(lines)) {
            return yield* replacement(
              output.id,
              lines,
              allow,
              typeof id === "string" && id !== output.id ? id : undefined,
            );
          }
          const items = yield* collection.list;
          if (!Arr.some(items, (item) => item.id === output.id)) {
            return yield* gone(output.id, output, id, allow);
          }
          return undefined;
        }
        const props = yield* kind.validate(news);
        if (output !== undefined) {
          const lines = identity(output, props);
          if (Arr.isArrayNonEmpty(lines)) {
            return yield* replacement(
              kind.key(props),
              lines,
              props.allowReplacement,
              props.id !== undefined && props.id !== output.id ? props.id : undefined,
            );
          }
        }
        const found = yield* find(props, output);
        if (found === undefined && output !== undefined) {
          return yield* gone(kind.key(props), output, props.id, props.allowReplacement);
        }
        if (found === undefined) return { action: "update" as const };
        const wanted = yield* kind.spec(router, props);
        // The router is as wanted, but the state may still hold what it was before a change made by hand (a name):
        // resources after this one read that. An update writes nothing then, and stores what is there.
        const current = output === undefined || Equal.equals(output, kind.attributes(found));
        return kind.same(found, wanted) && current
          ? ({ action: "noop" } as const)
          : { action: "update" as const, stables: ["id"] };
      }),

      reconcile: Effect.fn(function* ({
        news,
        output,
        session,
      }: {
        news: Props;
        output: Attrs | undefined;
        session: { readonly note: (message: string) => Effect.Effect<void> };
      }) {
        const props = yield* kind.validate(news);
        // An object the stack has (an update, or a retry of an interrupted adoption) whose props, known only now,
        // need a new one: the plan couldn't tell. Planning again shows the replacement. An object just adopted was
        // found by these props, so they never differ for it. Alchemy redoes an interrupted removal as a create of the
        // object it was removing, whatever the plan's diff said: there, planning again shows the same create.
        if (output !== undefined) {
          const lines = identity(output, props);
          if (Arr.isArrayNonEmpty(lines)) {
            return yield* ReplacementRequired.make({
              resourceType: kind.resourceType,
              object: kind.key(props),
              changes: Arr.map(lines, (line) => `${line} (known only while deploying)`),
              planAgain: true,
              otherwise:
                "if it shows a create instead (it redoes an interrupted removal), deploy once with the old " +
                "value, then change it",
            });
          }
        }
        // Ownership was settled before: by the state, or by the adoption gate (read), which hands what it took over
        // as `output`.
        const found = yield* find(props, output);
        // An object the stack has (an update, a retry of an interrupted adoption, or a redone removal), gone from the
        // router: a new one is a replacement, made only when allowed. Planning again shows it.
        if (found === undefined && output !== undefined && props.allowReplacement !== true) {
          return yield* ReplacementRequired.make({
            resourceType: kind.resourceType,
            object: kind.key(props),
            changes: [`${kind.noun} ${output.id} is gone from the router since the plan`],
            planAgain: true,
          });
        }
        // On the router, but never taken over: it appeared after the check (a device the router saw while a
        // replacement removed the old one first), so nothing says it is the stack's to change.
        if (found !== undefined && output === undefined) {
          return yield* NotTakenOver.make({
            resourceType: kind.resourceType,
            object: kind.key(props),
            id: found.id,
            replacing: false,
          });
        }
        const wanted = yield* kind.spec(router, props);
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
