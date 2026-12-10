// The run's own page reads the same was-in mark the Runs list does (the server's deletedProject only), so a run whose project was deleted
// says where it was while the project can be restored; without the mark it says nothing about a project.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { RunProjectLink } from "./RunProjectLink.js";
import { fixture, fresh, runItem, useFakeConnection } from "./projects.test-helpers.js";
import { forgetSweptWasIn } from "./was-in.js";
import { activeAccount } from "../connection/account.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));

let host: ActionHost | undefined;
const store = new Map<string, string>();
/** A note an older page kept in this browser (projects/was-in.ts does not read it). */
const oldNote = (runId: string, name: string) => store.set(`omega.studio.runs-was-in@${activeAccount()}`, JSON.stringify({ [runId]: name }));
const html = () => renderToStaticMarkup(host!.tree);
beforeEach(() => {
  store.clear(); forgetSweptWasIn();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); }, get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null } });
  vi.stubGlobal("document", { activeElement: null });
  fresh();
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

async function mountLink(runId: string) {
  host = new ActionHost(() => <RunProjectLink runId={runId} />);
  for (let turn = 0; turn < 6; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
}

describe("the project on a run whose project was deleted", () => {
  it("run page says Was in <name> (deleted) as plain text, with the 10-minute restore words, when the server marks the run", async () => {
    fixture.runs = [runItem("run_a", "succeeded", null, { deletedProject: { id: "proj_1", name: "Support triage" } } as never)];
    oldNote("run_a", "Old name");
    await mountLink("run_a");
    const note = controls(host!.tree, "run-project-was-in");
    expect(note).toHaveLength(1);
    expect(html()).toContain("Was in Support triage (deleted). The project can be restored for 10 minutes after it is deleted; after that this run has no project.");
    expect(html()).not.toContain("Old name");
    expect(store.size, "the older page's note is removed").toBe(0);
    expect(controls(host!.tree, "run-project-link")).toHaveLength(0);
    expect(html()).not.toContain("<a");
  });

  it("run page says nothing about a project for a run with no project and no kept record", async () => {
    fixture.runs = [runItem("run_a", "succeeded", null)];
    oldNote("run_other", "Support triage");
    await mountLink("run_a");
    expect(controls(host!.tree, "run-project-was-in")).toHaveLength(0);
    expect(html()).not.toContain("Was in");
    expect(html()).not.toContain("No project");
  });
});
