import { normalisedForDisplay } from "./display-normalise.js";
import { ownField } from "./own-fields.js";
import { APP_ONLY_OPTIONS } from "./run-call-problems.js";

/** Options of one run (`app.run`, or `run` in `runAgent`). The app does not read them. */
const RUN_ONLY_OPTIONS = [
  "signal",
  "sessionId",
  "userId",
  "orgId",
  "workspaceId",
  "metadata",
  "history",
  "maxToolCalls",
  "toolCallBudget",
  "model",
  "modelSettings",
  "onModelStreamEvent",
] as const;

const warned = new Set<string>();

/** Warns once per text, which names the option only: the values stay out of the message. */
function warnIgnored(
  options: object,
  names: readonly string[],
  message: (name: string) => string,
): void {
  for (const name of names) {
    if (ownField(options as Record<string, unknown>, name) === undefined) continue;
    const text = message(name);
    if (warned.has(text)) continue;
    warned.add(text);
    if (typeof process !== "undefined")
      process.emitWarning?.(text, { type: "OmegaOptionWarning", code: "OMEGA_OPTION_IGNORED" });
  }
}

/** Says that a tool written with `parameters`, the field of other libraries, and no `inputSchema` takes no arguments. */
export function warnToolParameters(definition: {
  readonly name: string;
  readonly inputSchema?: unknown;
}): void {
  if (definition.inputSchema !== undefined) return;
  warnIgnored(
    definition,
    ["parameters"],
    (name) =>
      `The field "${name}" of tool "${normalisedForDisplay(String(definition.name))}" was ignored, so the model sees a tool without arguments. Pass a JSON Schema as inputSchema, or a Zod schema as schema.`,
  );
}

/** Says that the Zod or other library schema in a tool's `inputSchema` gives no JSON Schema and is used as it is. */
export function warnToolSchema(definition: { readonly name: string }): void {
  warnIgnored(
    definition,
    ["inputSchema"],
    (name) =>
      `The schema in "${name}" of tool "${normalisedForDisplay(String(definition.name))}" cannot be written as JSON Schema by its library, so the model sees the library's own fields and this schema checks no arguments. Pass a JSON Schema as inputSchema, with Zod 4 for example z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }).`,
  );
}

/** Says that an app option among one run's options has no effect. */
export function warnAppOptionsOnRun(options: object): void {
  warnIgnored(
    options,
    APP_ONLY_OPTIONS,
    (name) =>
      `The run option "${name}" was ignored: a run does not read it. Pass it to createOmega, or to runAgent beside "run".`,
  );
}

/** Says that a run option beside `run` in `runAgent` has no effect, unless `run` holds the same value. */
export function warnRunOptionsOnAgent(options: object): void {
  const given = options as Record<string, unknown>;
  const run = ownField(given, "run");
  const inRun = (typeof run === "object" && run !== null ? run : {}) as Record<string, unknown>;
  warnIgnored(
    options,
    RUN_ONLY_OPTIONS.filter((name) => ownField(inRun, name) !== ownField(given, name)),
    (name) =>
      `The runAgent option "${name}" was ignored: it belongs to one run. Pass it inside "run": runAgent(agent, input, { run: { ${name} } }).`,
  );
}
