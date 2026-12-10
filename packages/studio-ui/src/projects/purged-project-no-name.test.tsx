// A deleted project's runs carry `deletedProject` only inside its 10-minute restore window. After it the server purges the project:
// its runs list with project null and no deletedProject, and they read as runs with no project, on the run's page and in the Runs list,
// even when this page showed them as deleted earlier in the same session or an older page left a note of the name in this browser.
// Deterministic fixture checks (fake server); not browser or live-server evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { activeAccount } from "../connection/account.js";
import { RunsScreen } from "../runs/RunsSheet.js";
import { RunProjectLink } from "./RunProjectLink.js";
import { fixture, fresh, project, purgeProject, runItem, useFakeConnection } from "./projects.test-helpers.js";
import { deletedProjectOf, forgetSweptWasIn } from "./was-in.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => useFakeConnection(), useOptionalConnection: () => useFakeConnection() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../annotation-queues/AddToQueue.js", () => ({ AddToQueue: () => null }));

let host: ActionHost | undefined;
const store = new Map<string, string>();
const html = () => renderToStaticMarkup(host!.tree);
const listed = () => controls(host!.tree, "runs-row").map((row) => String((row.props as Record<string, unknown>)["data-run-id"]));
const settle = async () => { for (let turn = 0; turn < 8; turn++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };
const mount = async (view: () => JSX.Element) => { host?.unmount(); host = new ActionHost(view); await settle(); };
/** A note an older page kept in this browser: the run id beside its deleted project's name. */
const oldNotes = (notes: Record<string, string>) => store.set(`omega.studio.runs-was-in@${activeAccount()}:support-agent`, JSON.stringify(notes));

beforeEach(() => {
  fresh(); store.clear(); forgetSweptWasIn();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); },
    get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null
  } });
  vi.stubGlobal("document", { activeElement: null });
  const gone = project("proj_1", "Support triage", { runCount: 2 });
  fixture.deleted = [gone];
  fixture.runs = [runItem("run_a", "succeeded", "proj_1"), runItem("run_b", "succeeded", "proj_1"), runItem("run_c", "failed", null)];
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a run of a purged project", () => {
  it("the run's page says nothing about a project once the server purges it, after saying Was in <name> (deleted) inside the window", async () => {
    oldNotes({ run_b: "Support triage" });
    await mount(() => <RunProjectLink runId="run_a" />);
    expect(html()).toContain("Was in Support triage (deleted)");
    expect(html()).toContain("can be restored for 10 minutes after it is deleted; after that this run has no project.");

    purgeProject("proj_1");
    for (const runId of ["run_a", "run_b"]) {
      await mount(() => <RunProjectLink runId={runId} />);
      expect(controls(host!.tree, "run-project-was-in"), runId).toHaveLength(0);
      expect(controls(host!.tree, "run-project-link"), runId).toHaveLength(0);
      expect(html(), runId).not.toContain("Was in");
      expect(html(), runId).not.toContain("(deleted)");
    }
    expect([...store.values()].some((value) => value.includes("Support triage")), "no copy of the name is left in this browser").toBe(false);
  });

  it("the Runs list shows the purged project's runs under No project, without Was in words", async () => {
    oldNotes({ run_b: "Support triage", run_c: "Refunds" });
    await mount(() => <RunsScreen navigate={vi.fn()} project="deleted" />);
    expect(listed()).toEqual(["run_a", "run_b"]);

    purgeProject("proj_1");
    await mount(() => <RunsScreen navigate={vi.fn()} project="deleted" />);
    expect(listed()).toEqual([]);
    await mount(() => <RunsScreen navigate={vi.fn()} project="none" />);
    expect(listed()).toEqual(["run_a", "run_b", "run_c"]);
    await mount(() => <RunsScreen navigate={vi.fn()} />);
    expect(controls(host!.tree, "runs-row-was-in")).toHaveLength(0);
    expect(html()).not.toContain("Was in");
    expect(html()).not.toContain("(deleted)");
    expect(html()).not.toContain("Refunds");
  });

  it("deletedProjectOf follows the server's mark only", () => {
    oldNotes({ run_b: "Support triage" });
    const marked = { ...runItem("run_a", "succeeded", null), deletedProject: { id: "proj_1", name: "Support triage" } };
    expect(deletedProjectOf(marked)).toBe("Support triage");
    expect(deletedProjectOf(runItem("run_a", "succeeded", null))).toBeUndefined();
    expect(deletedProjectOf(runItem("run_b", "succeeded", null))).toBeUndefined();
  });
});
