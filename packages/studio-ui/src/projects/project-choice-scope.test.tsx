// @vitest-environment jsdom
// The project kept beside Run belongs to the account that chose it (the server's origin and the caller its info names): another
// account in the same browser does not see it, a sign-out drops it, a name kept before choices were kept per account is not read,
// and a kept name the caller's project list does not hold is dropped. Deterministic storage and hook checks; not browser evidence.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioConnection } from "../connection/connection.js";
import { keepProject, keepProjectForNextRuns, readKeptProject, useKeptProject } from "./project-choice-store.js";

const held = vi.hoisted(() => {
  const projects: string[] = [];
  const api = { listProjects: async () => ({ items: projects.map((name, index) => ({ id: `proj_${index}`, name })), nextCursor: null }) };
  return { projects, value: { connection: { call: (work: (client: unknown) => Promise<unknown>) => work(api) }, epoch: 1, gate: { kind: "ready" } } };
});
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useOptionalConnection: () => held.value
}));

const original = globalThis.fetch;
let caller: { name: string; kind: string } | null = null;
beforeEach(() => {
  window.localStorage.clear();
  held.projects.length = 0;
  globalThis.fetch = (async () => new Response(JSON.stringify({ protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve" }, caller }),
    { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
});
afterEach(() => { globalThis.fetch = original; });

async function signIn(name: string): Promise<StudioConnection> {
  caller = { name, kind: "user" };
  const connection = new StudioConnection("http://studio.test", "fixture-key");
  await connection.probe();
  return connection;
}

describe("the kept project choice per account", () => {
  it("is not shown to another caller of the same server in this browser", async () => {
    await signIn("Ada");
    keepProject("support", "Ada's payroll audit");
    expect(readKeptProject("support")).toBe("Ada's payroll audit");
    await signIn("Bob");
    expect(readKeptProject("support")).toBe("");
  });

  it("is dropped from this browser on sign-out", async () => {
    const connection = await signIn("Ada");
    keepProject("support", "Ada's payroll audit");
    connection.signOut();
    const left = Object.keys(window.localStorage).filter((key) => window.localStorage.getItem(key) === "Ada's payroll audit");
    expect(left).toEqual([]);
  });

  it("is not read from the shared key kept before choices were kept per account", async () => {
    window.localStorage.setItem("omega-studio-project:support", "Someone else's project");
    await signIn("Bob");
    expect(readKeptProject("support")).toBe("");
  });

  it("is dropped when the caller's project list does not hold it", async () => {
    await signIn("Ada");
    keepProject("support", "Deleted elsewhere");
    held.projects.push("Support triage");
    const seen: string[] = [];
    const Probe = () => { seen.push(useKeptProject("support")[0]); return null; };
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root: Root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => root.unmount());
    expect(seen.at(-1)).toBe("");
    expect(readKeptProject("support")).toBe("");
  });

  it("is dropped for every agent and for next runs when one agent's project list does not hold it", async () => {
    await signIn("Ada");
    keepProjectForNextRuns("Deleted elsewhere");
    keepProject("billing", "");
    keepProject("never-opened", "Deleted elsewhere");
    held.projects.push("Support triage");
    const Probe = () => { useKeptProject("support"); return null; };
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root: Root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => root.unmount());
    expect(Object.keys(window.localStorage).filter((key) => window.localStorage.getItem(key) === "Deleted elsewhere")).toEqual([]);
    expect(readKeptProject("never-opened")).toBe("");
    expect(readKeptProject("billing")).toBe("");
  });

  it("is not dropped by the previous account's names when the key changes on a ready page", async () => {
    await signIn("Bob");
    keepProject("support", "Bob's project");
    await signIn("Ada");
    held.projects.push("Ada's project");
    const seen: string[] = [];
    const Probe = () => { seen.push(useKeptProject("support")[0]); return null; };
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    const root: Root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    // A new key on the same ready page: the epoch stays, the account changes, and Bob's own list holds his kept project.
    held.projects.splice(0, held.projects.length, "Bob's project");
    await act(async () => { await signIn("Bob"); });
    for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    act(() => root.unmount());
    expect(readKeptProject("support")).toBe("Bob's project");
    expect(seen.at(-1)).toBe("Bob's project");
  });
});
