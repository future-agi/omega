/**
 * The extra sentence for an export that looks like an agent whose `model` is an object, such as the value of
 * `chatCompletionsModel(...)`: a plain object, or what `agent(...)` returns, which holds the model in its `spec`. An
 * agent names its model by id; the provider is registered on `createOmega`.
 */
export function modelObjectHint(value: unknown): string {
  if (!isObject(own(value, "model")) && !isObject(own(own(value, "spec"), "model"))) return "";
  return " An agent refers to its model by id, not by a model object. Register the provider on createOmega, " +
    'for example createOmega({ providers: [chatCompletionsModel({ id: "my-model", model: "my-model", baseUrl })] }), where model is the name the endpoint knows it by, ' +
    'and set the agent\'s model: <id>, for example model: "my-model".';
}

/** What an export is declared as and what it is, for the message of a wrong kind: "an agent", "a workflow". */
export const aKind = (kind: string): string => `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind}`;

/** What to write when the export is of another kind than omega.studio.json says; nothing when no kind takes it. */
export const rightKindHint = (actual: string | undefined, source: string): string | null =>
  actual === undefined || source !== "manifest" ? null : `Write "kind": ${JSON.stringify(actual)} for this entry in omega.studio.json.`;

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
/** An own data field: a getter of the project's code is not run for a hint. */
const own = (value: unknown, name: string): unknown =>
  isObject(value) ? (Object.getOwnPropertyDescriptor(value, name)?.value as unknown) : undefined;
