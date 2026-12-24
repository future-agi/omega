import type { TraceEvent } from "@omega/core";

const NAMES: Readonly<Record<string, string>> = {
  temperature: "temperature",
  topP: "top_p",
  topK: "top_k",
};

/** `omega run`'s line for sampling settings of the agent file that the model does not take, so Omega did not send them. */
export function settingsNotSentLine(events: readonly TraceEvent[]): string | undefined {
  for (const event of events) {
    if (event.kind !== "model.requested") continue;
    const applied = event.data.appliedDefaults;
    const notSent =
      typeof applied === "object" && applied !== null && !Array.isArray(applied)
        ? applied.notSent
        : undefined;
    const names = (Array.isArray(notSent) ? notSent : []).flatMap((name) =>
      typeof name === "string" && NAMES[name] !== undefined ? [NAMES[name]] : [],
    );
    if (names.length > 0)
      return `omega run: ${String(event.data.model ?? "this model")} takes no ${names.join(", ")}, so the setting was not sent.`;
  }
  return undefined;
}
