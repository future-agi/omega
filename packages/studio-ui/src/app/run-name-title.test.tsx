// The shown branch's name in the tab's title and the conversation's crumb says what a fork's edit changed by its keys
// alone: the tab's title is kept in the browser's history (and synced history, window lists), so an edited value, which
// may be a credential pasted into an ordinary field, never goes in.
// Drives the real RunName and its reads on the Node lifecycle host (presets/actions.test-helpers.ts).
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { RunName } from "./RunName.js";
import { namesRefresh, pageTitle } from "./page-title.js";

const SECRET_VALUE = "sk-live-AbC9xY2zQ8wV7uT6sR5pQ4";
const PLAIN_VALUE = "Gamma parcel note";

const checkpoint = (id: string, route: unknown) => ({ id, phase: "after_superstep", superstep: 1, state: { nodes: { route }, state: {} } });
const step = (nodeId: string, output: unknown) => ({ nodeId, superstep: 1, output, kind: "tool", status: "succeeded", input: null,
  startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z" });
const parent = { id: "parent", status: "succeeded", threadId: "t", checkpoints: [checkpoint("cp-1", { note: "left" })],
  steps: [step("input", { message: "Hello" }), step("route", { note: "left" })] };
const fork = (id: string, note: string) => ({ ...parent, id, checkpoints: [checkpoint(`${id}-cp`, { note })],
  steps: [step("input", { message: "Hello" }), step("route", { note })],
  lineage: { relation: "fork", parentRunId: "parent", parentCheckpointId: "cp-1", parentStep: 2, rootRunId: "parent",
    editedNodeIds: ["route"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-16T00:00:02Z" } });
const views = new Map<string, unknown>([["parent", parent], ["fork-s", fork("fork-s", SECRET_VALUE)], ["fork-p", fork("fork-p", PLAIN_VALUE)]]);
const api = {
  getThread: async () => ({ id: "t", runs: [{ id: "parent" }, { id: "fork-s", parentRunId: "parent", relation: "fork" },
    { id: "fork-p", parentRunId: "parent", relation: "fork" }] }),
  getRun: async (id: string) => views.get(id) as StudioRunView
};
const connection = { call: <T,>(work: (client: typeof api) => Promise<T>) => work(api) };

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: { kind: "ready" }, epoch: 1 }) }));

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

async function titleOf(runId: string): Promise<{ run: string | undefined; title: string }> {
  let run: string | undefined;
  host = new ActionHost(() => createElement(RunName, { threadId: "t", runId, refresh: "1", onName: (_thread, _run, name) => { run = name; } }));
  await host.settle();
  host.unmount(); host = undefined;
  return { run, title: pageTitle({ run, thread: "Where is parcel B-77?", entry: "Support", project: "support-desk" }) };
}

describe("the shown fork's name in the tab title and crumb", () => {
  it("names a fork by the edited key alone, never by any part of the edited value", async () => {
    const secret = await titleOf("fork-s");
    expect(secret.run !== undefined, "the shown fork is named").toBe(true);
    for (const part of [SECRET_VALUE, SECRET_VALUE.slice(0, 3), "sk-live", "AbC9", "'"]) {
      expect(secret.title.includes(part), "the title carries a part of the edited value").toBe(false);
    }
    expect(secret.run, "a credential-shaped edit is named by its key").toBe("Branch 2 · Fork: note changed at Route");
    const plain = await titleOf("fork-p");
    expect(plain.title.includes("Gamma"), "the title carries an ordinary edited value").toBe(false);
    expect(plain.run, "an ordinary edit is named by its key too").toBe("Branch 3 · Fork: note changed at Route");
  });
});

it("names a fork the same before and after a reload: once it ends, its name is read again", async () => {
  const names: (string | undefined)[] = [];
  const runs = (status: "running" | "succeeded") => [{ id: "parent", status: "succeeded" as const }, { id: "fork-p", relation: "fork", status }];
  let status: "running" | "succeeded" = "running";
  // It has just started: its record holds no checkpoint yet.
  const ended = views.get("fork-p") as { readonly steps: readonly { readonly nodeId: string }[] };
  views.set("fork-p", { ...ended, status, checkpoints: [], steps: [] });
  host = new ActionHost(() => createElement(RunName, { threadId: "t", runId: "fork-p", refresh: namesRefresh(runs(status)), onName: (_thread, _run, name) => { names.push(name); } }));
  await host.settle();
  expect(names.at(-1)).toBe("Branch 3 · Fork: edited at Route");
  views.set("fork-p", ended);
  status = "succeeded";
  host.render(); await host.settle();
  expect(names.at(-1)).toBe("Branch 3 · Fork: note changed at Route");
});

it("reads the names again only for a run that is added and a fork that ends", () => {
  const run = (id: string, status: "running" | "succeeded", relation?: string) => ({ id, status, relation });
  expect(namesRefresh([run("a", "running")])).toBe(namesRefresh([run("a", "succeeded")]));
  expect(namesRefresh([run("a", "running", "replay")])).toBe(namesRefresh([run("a", "succeeded", "replay")]));
  expect(namesRefresh([run("a", "running", "fork")])).not.toBe(namesRefresh([run("a", "succeeded", "fork")]));
  expect(namesRefresh([run("a", "succeeded")])).not.toBe(namesRefresh([run("a", "succeeded"), run("b", "succeeded")]));
});
