/** Options of the app (`createOmega`, or `runAgent` itself). A run does not read them. */
export const APP_ONLY_OPTIONS = [
  "maxTurns",
  "onTurnLimit",
  "toolTimeoutMs",
  "spendBudget",
  "approveTool",
  "approvalRiskThreshold",
  "approvalRequired",
  "guardrailChecks",
  "validateToolInput",
  "tools",
  "providers",
  "memory",
] as const;

/** The error for a second argument of `run` that is neither an input nor an object with a run option. */
export function unknownRunOptions(value: object): TypeError {
  const names = Object.keys(value);
  const shown =
    names
      .slice(0, 5)
      .map((name) => JSON.stringify(name.slice(0, 40)))
      .join(", ") + (names.length > 5 ? ", ..." : "");
  const app = names.some((name) => (APP_ONLY_OPTIONS as readonly string[]).includes(name))
    ? ` Pass ${names.length === 1 ? "it" : "options of the app, such as " + JSON.stringify(names.find((name) => (APP_ONLY_OPTIONS as readonly string[]).includes(name))) + ","} to createOmega, or to runAgent beside "run".`
    : "";
  return new TypeError(
    `run() got an object with no run option it knows: ${shown}.${app} ` +
      `Run options are, for example, sessionId, signal, history and maxToolCalls. An input is text, a list of parts such as [{ type: "text", text: "..." }], or { input: ... }. ` +
      `To name an agent, pass its id first: app.run("agent-id", input, options).`,
  );
}

/** `Unknown agent: <id>`, and the right id when the text is the name of an agent. */
export function unknownAgentMessage(
  given: string,
  agents: Iterable<{ readonly id: string; readonly name: string }>,
): string {
  const wanted = String(given).trim().toLowerCase();
  for (const agent of agents) {
    if (
      (typeof agent.name === "string" && agent.name.trim().toLowerCase() === wanted) ||
      agent.id.toLowerCase() === wanted
    ) {
      return `Unknown agent: ${given}. Did you mean ${JSON.stringify(agent.id)}? An agent is called by its id, not its name.`;
    }
  }
  return `Unknown agent: ${given}`;
}

/** The error for an input list whose items have no `type`, such as chat messages; `undefined` for any other input. */
export function untypedInputError(
  messages: readonly { readonly content: unknown }[],
): TypeError | undefined {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content as readonly unknown[]) {
      if (
        typeof part === "object" &&
        part !== null &&
        typeof (part as { type?: unknown }).type === "string"
      )
        continue;
      const chat = typeof part === "object" && part !== null && "role" in part;
      return new TypeError(
        chat
          ? `The input is a list of chat messages. Pass the new message as the input and the earlier ones as history: app.run(text, { history: messages }).`
          : `An item of the input list has no type. Pass text, or a list of parts such as { type: "text", text: "..." }.`,
      );
    }
  }
  return undefined;
}
