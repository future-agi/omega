import type { TraceEvent } from "@omega/core";

const NAMES: Readonly<Record<string, string>> = {
  temperature: "temperature",
  topP: "top_p",
  topK: "top_k",
  thinkingBudget: "thinking budget",
};

/** `omega run`'s line for settings of the agent file that the model does not take, so Omega did not send them. */
export function settingsNotSentLine(events: readonly TraceEvent[]): string | undefined {
  for (const [index, event] of events.entries()) {
    if (event.kind !== "model.requested") continue;
    const applied = event.data.appliedDefaults;
    const notSent =
      typeof applied === "object" && applied !== null && !Array.isArray(applied)
        ? applied.notSent
        : undefined;
    const names = (Array.isArray(notSent) ? notSent : []).flatMap((name) =>
      typeof name === "string" && NAMES[name] !== undefined ? [NAMES[name]] : [],
    );
    if (names.length === 0) continue;
    const list =
      names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
    const decides = names.includes(NAMES.thinkingBudget!)
      ? " The model decides itself how much to think."
      : "";
    return `omega run: ${answeringModel(events, index)} takes no ${list}, so ${names.length === 1 ? "the setting was" : "these settings were"} not sent.${decides}`;
  }
  return undefined;
}

/** The model that answered request `index`: the default before it, when the provider refused the default. */
function answeringModel(events: readonly TraceEvent[], index: number): string {
  const asked = String(events[index]!.data.model ?? "this model");
  const answer = events
    .slice(index + 1)
    .find((event) => event.kind === "model.responded" || event.kind === "model.requested");
  const answered = answer?.kind === "model.responded" ? answer.data.responseModel : undefined;
  return typeof answered !== "string" ||
    answered === "" ||
    asked.includes(answered) ||
    answered.includes(asked.slice(asked.indexOf(":") + 1))
    ? asked
    : answered;
}
