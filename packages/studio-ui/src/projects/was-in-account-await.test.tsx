// A delete keeps no "was in <project>" notes in this browser for any account (the server marks the runs), and an older page's notes are
// read by no account: the first look at a run's deleted project removes them. Deterministic checks against a fake server; not browser evidence.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "@omega/studio-protocol/client";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { ProjectsScreen } from "./ProjectsScreen.js";
import { api, fixture, fresh, project, runItem } from "./projects.test-helpers.js";
import { deletedProjectOf, forgetSweptWasIn } from "./was-in.js";
import { ANONYMOUS_CALLER, activeAccount, setActiveAccount } from "../connection/account.js";

// A run list read, were the delete to make one, would wait for `release`, so the account can change in between.
let release: () => void = () => undefined;
let started: () => void = () => undefined;
const held: StudioClient = Object.create(api) as StudioClient;
held.listRuns = async (query) => {
  const gate = new Promise<void>((resolve) => { release = resolve; });
  started();
  await gate;
  return api.listRuns(query);
};
const heldConnection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(held), get info() { return { store: { deletesRuns: true } }; } };

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: heldConnection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let host: ActionHost | undefined;
const store = new Map<string, string>();
const keyOf = (account: string, entryId: string) => `omega.studio.runs-was-in@${encodeURIComponent(account)}:${entryId}`;
beforeEach(() => {
  fresh(); store.clear(); forgetSweptWasIn();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); }, get length() { return store.size; }, key: (index: number) => [...store.keys()][index] ?? null } });
  setActiveAccount("http://studio.test|user:ada");
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); setActiveAccount(`|${ANONYMOUS_CALLER}`); });

describe("the was-in notes and a delete", () => {
  it("a delete reads no runs and keeps no note for any account, even when the account changes before it ends", async () => {
    fixture.projects = [project("proj_1", "Checkout QA", { runCount: 1 })];
    fixture.runs = [runItem("run_a", "succeeded", "proj_1")];
    host = new ActionHost(() => <ProjectsScreen navigate={vi.fn()} />);
    await host.settle();
    click(host, "project-delete");
    click(host, "project-delete-yes");
    setActiveAccount("http://studio.test|user:bob");
    release();
    await host.settle(); await host.settle();
    expect(fixture.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    expect(store.size).toBe(0);
  });

  it("an older page's notes are read by no account, its own included, and the first look removes them", () => {
    const ada = "http://studio.test|user:ada";
    store.set(keyOf(ada, "support"), JSON.stringify({ run_a: "Checkout QA" }));
    setActiveAccount(ada);
    expect(activeAccount()).toBe(encodeURIComponent(ada));
    expect(deletedProjectOf({ id: "run_a", project: null, entryId: "support" })).toBeUndefined();
    expect(store.size).toBe(0);
  });
});
