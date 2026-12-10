// A run command's `update` as LangGraph takes it: an object, or a list of (key, value) pairs in which a channel may appear
// more than once. A channel with a reducer takes each value in order (langgraph/channels/binop.py:127-145 reduces every value;
// types.py:877-884 keeps a pair list as given and pregel/_io.py:76-78 writes one value per pair). A channel without one takes a
// single value per step: LastValue.update raises InvalidUpdateError for more (channels/last_value.py:56-64). One concern: which
// repeats a native workflow's state can take, and the refusal that says so.

import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";

/** The channels the workflow of `entryId` declares (each has a reducer); empty for an entry that declares none. */
export function declaredChannels(state: StudioServerState, entryId: string | null | undefined): Readonly<Record<string, unknown>> {
  const workflow = entryId == null ? undefined : state.executions.get(entryId)?.fixture.workflow;
  const declaration = workflow === undefined || !Object.hasOwn(workflow, "state") ? undefined : workflow.state;
  return declaration !== undefined && Object.hasOwn(declaration, "channels") ? declaration.channels : {};
}

/** The first key named more than once that no declared channel can take, or undefined when every repeat has a reducer. */
export function repeatedWithoutReducer(entries: ReadonlyArray<readonly [string, unknown]>, channels: Readonly<Record<string, unknown>>): string | undefined {
  const seen = new Set<string>();
  for (const [key] of entries) {
    if (seen.has(key) && !Object.hasOwn(channels, key)) return key;
    seen.add(key);
  }
  return undefined;
}

/** LangGraph's InvalidUpdateError for a channel without a reducer that is written twice in one step, as a 400 naming `command.update`. */
export function repeatedWithoutReducerRefusal(key: string): StudioProtocolError {
  return new StudioProtocolError("invalid_run",
    `command.update names ${JSON.stringify(key)} more than once, and a channel without a reducer takes one value per step (LangGraph's InvalidUpdateError). Name it once, or declare a reducer for it.`,
    400, { field: "command.update" });
}
