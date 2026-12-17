import * as Plan from "alchemy/Plan";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";

/** Every planned action, by logical id; deletions included. */
export const actions = (plan: Plan.Plan) =>
  Record.fromEntries(
    Arr.map(Plan.describePlan(plan).resources, (row) => [row.logicalId, row.action] as const),
  );
