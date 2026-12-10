export const TASK_TREE_ROUTE_CHOICES = ["elastic", "background", "direct", "society", "auto"] as const;

export type TaskTreeRouteChoice = (typeof TASK_TREE_ROUTE_CHOICES)[number];

export const TASK_TREE_ROUTE_CHOICES_DETAIL =
  "elastic, background, direct, society, or auto (explicit fixed-society compatibility escape)";

export const TASK_TREE_ROUTE_SCHEMA_POLICY =
  "Defaults to elastic: background first, direct coordinator nodes when ready, then elastic for society nodes. " +
  "Use society for delegated fixed-society parallelTeams; use auto only as an explicit fixed-society compatibility escape.";

export function taskTreeRouteSchemaDescription(action: "advance" | "drive"): string {
  return `Which ${action} path to allow. ${TASK_TREE_ROUTE_SCHEMA_POLICY}`;
}

export function isTaskTreeRouteChoice(value: string): value is TaskTreeRouteChoice {
  return (TASK_TREE_ROUTE_CHOICES as readonly string[]).includes(value);
}
