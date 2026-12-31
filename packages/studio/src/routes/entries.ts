// `GET /studio/v1/entries` and `GET /studio/v1/entries/{entryId}`: every declared entry with its load
// status, before any run, and what it declares about itself for Home (a purpose line and example inputs,
// project/entry-about.ts). A failed entry is listed with its named error (one whose env file cannot be read
// names that file); no env value is.

import { STUDIO_BRIDGE_STATE_EDIT_CONTINUE_FIELD, STUDIO_BRIDGE_STATE_EDIT_FIELD, STUDIO_BRIDGE_STATE_EDIT_VALUE, type StudioEntry, type StudioEntryList, type StudioEntryStateChannel } from "@omega/studio-protocol";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import { takesBridgeEditedFork, takesBridgeStateEdit } from "../fork/bridge-state-edit.js";
import { studioEntryAgents } from "../team/carried.js";
import { projectEntryAbout } from "../project/entry-about.js";
import { projectEntryDisplayMetadata, type StudioProjectEntry } from "../project/types.js";
import { entryFromRoute } from "./entry-lookup.js";
import type { StudioRoute, StudioServerState } from "./route.js";

const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** The channels a native workflow declares with the name of each reducer; undefined when it declares none. */
function stateChannelsOf(workflow: unknown): StudioEntryStateChannel[] | undefined {
  const channels = own(own(workflow, "state"), "channels");
  if (channels === null || typeof channels !== "object") return undefined;
  const list = Object.keys(channels).map((name) => {
    const reducer = own(own(channels, name), "reducer");
    const description = own(own(channels, name), "description");
    return { name, reducer: typeof reducer === "string" ? reducer : "custom", ...(typeof description === "string" && description.trim() !== "" ? { description } : {}) };
  });
  return list.length === 0 ? undefined : list;
}

export function studioEntryView(state: StudioServerState, entry: StudioProjectEntry): StudioEntry {
  const stateChannels = stateChannelsOf(state.executions.get(entry.id)?.fixture.workflow);
  const agents = studioEntryAgents(entry.body, () => state.devStore.team.members(entry.id));
  return {
    id: entry.id,
    kind: entry.kind,
    label: entry.label,
    source: { module: entry.source.module, export: entry.source.export },
    status: entry.body === undefined ? "error" : "ready",
    loadError: entry.loadError === undefined ? null : shownLoadError(entry.loadError),
    runnable: state.executions.has(entry.id),
    default: state.defaultEntryId === entry.id,
    fingerprint: state.fingerprints.get(entry.id) ?? null,
    ...projectEntryDisplayMetadata(entry),
    ...projectEntryAbout(entry),
    // Only a LangGraph bridge entry the thread-state route would take (the same check), so the page offers an edit only there.
    // (and only with the bridge app present, which updateBridgeThreadState also needs)
    ...(entry.kind === BRIDGE_ENTRY_KIND && state.executions.get(entry.id)?.fixture.app !== undefined
      && takesBridgeStateEdit(state.executions.get(entry.id)?.fixture.workflow.metadata)
      ? { [STUDIO_BRIDGE_STATE_EDIT_FIELD]: STUDIO_BRIDGE_STATE_EDIT_VALUE } : {}),
    // Likewise the edited-fork capability: a state-edit fork the process applies and continues (the fork panel's gate).
    ...(stateChannels === undefined ? {} : { stateChannels }),
    ...(agents === undefined ? {} : { agents }),
    ...(entry.toolJournal === undefined ? {} : { toolJournal: entry.toolJournalInMemory === true ? "none" as const : entry.toolJournal }),
    ...(entry.kind === BRIDGE_ENTRY_KIND && takesBridgeEditedFork(state.executions.get(entry.id)?.fixture.workflow.metadata)
      ? { [STUDIO_BRIDGE_STATE_EDIT_CONTINUE_FIELD]: true as const } : {})
  };
}

export const entriesRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/entries", group: "api", operationId: "listEntries",
    handle: ({ reply, state }) => {
      const list: StudioEntryList = { entries: state.project.entries.map((entry) => studioEntryView(state, entry)) };
      reply.json(200, list);
    }
  },
  {
    method: "GET", path: "/studio/v1/entries/{entryId}", group: "api", operationId: "getEntry",
    handle: (context) => context.reply.json(200, studioEntryView(context.state, entryFromRoute(context)))
  }
];

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { shownLoadError } from "../auth/visitors.js";
