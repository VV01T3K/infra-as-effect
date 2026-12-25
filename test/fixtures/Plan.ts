import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";

/** Every planned action, by its resource's full name (namespaces included); deletions included. */
export const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.fqn, row.action] as const),
  );
