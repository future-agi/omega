/**
 * The extra sentence for an export that looks like an agent whose `model` is an object, such as the value of
 * `chatCompletionsModel(...)`. An agent names its model by id; the provider is registered on `createOmega`.
 */
export function modelObjectHint(value: unknown): string {
  if (typeof value !== "object" || value === null) return "";
  const model = Object.getOwnPropertyDescriptor(value, "model")?.value as unknown;
  if (typeof model !== "object" || model === null) return "";
  return " An agent refers to its model by id, not by a model object. Register the provider on createOmega, " +
    'for example createOmega({ providers: [chatCompletionsModel({ id: "my-model", baseUrl })] }), and set the agent\'s model: <id>, ' +
    'for example model: "my-model".';
}
