// @vitest-environment jsdom
// The "was in <project>" notes an older page kept are read by no account and removed on the first look, whichever account kept them.
// An agent's remembered label belongs to the account that saw it (the server's origin and the caller its info names): another caller in
// the same browser does not read it.
// Deterministic storage checks against a fake info answer; not browser evidence.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudioConnection } from "../connection/connection.js";
import { deletedProjectOf, forgetSweptWasIn } from "./was-in.js";
import { activeAccount } from "../connection/account.js";
import { agentName, knownAgentName } from "../story/agent-name.js";

const original = globalThis.fetch;
let caller: { name: string; kind: string } | null = null;
/** A note an older page kept for the active account and agent. */
const oldNote = (runId: string, name: string, entryId: string) => window.localStorage.setItem(`omega.studio.runs-was-in@${activeAccount()}:${entryId}`, JSON.stringify({ [runId]: name }));
beforeEach(() => {
  window.localStorage.clear(); forgetSweptWasIn();
  globalThis.fetch = (async () => new Response(JSON.stringify({ protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve" }, caller }),
    { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
});
afterEach(() => { globalThis.fetch = original; });

async function signIn(name: string | null, origin = "http://studio.test"): Promise<void> {
  caller = name === null ? null : { name, kind: "user" };
  await new StudioConnection(origin, "fixture-key").probe();
}

describe("the was-in notes per account", () => {
  it("are read by no caller, and the notes of every account and the unscoped ones are removed", async () => {
    await signIn("Ada");
    oldNote("run_a", "Ada's payroll audit", "support");
    window.localStorage.setItem("omega.studio.runs-was-in", JSON.stringify({ run_a: "Someone else's project" }));
    window.localStorage.setItem("omega.studio.runs-was-in:support", JSON.stringify({ run_b: "Someone else's project" }));
    await signIn("Bob");
    oldNote("run_b", "Bob's refunds", "support");
    expect(deletedProjectOf({ id: "run_a", project: null, entryId: "support" })).toBeUndefined();
    expect(deletedProjectOf({ id: "run_b", project: null, entryId: "support" })).toBeUndefined();
    expect(window.localStorage.length).toBe(0);
  });
});

describe("an agent's remembered label per account", () => {
  it("is not given to another caller of the same server", async () => {
    await signIn("Ada");
    expect(agentName("support", "Ada's payroll bot")).toBe("Ada's payroll bot");
    expect(knownAgentName("support")).toBe("Ada's payroll bot");
    await signIn("Bob");
    expect(knownAgentName("support")).toBeUndefined();
    expect(agentName("support", undefined)).toBe("Support");
  });
});
