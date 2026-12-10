// Deterministic scripted-provider evidence: `createOmegaAgent({ actionFollowThrough })` reaches core's run option.
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type ModelProvider, type ModelRequest, type OmegaRuntimeRunOptions } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./index.js";
import { agentId, call, cleanup, workspace } from "./phase3.fixture.js";

const NOTE = "If the user confirmed, carry out the action now with the tool; if they declined or changed the request, respond accordingly without acting.";
const QUESTION = "I can fix the typo in data/east.csv. Shall I run workspace_edit on it?";
const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await cleanup(dirs); });

/** Two turns of one local session: the agent proposes workspace_edit (a mutating tool), then the user says yes. */
async function confirm(options: { actionFollowThrough?: false | { maxContinuations: number } }) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "aft-script", supports: ["text"], async generate(request) {
    requests.push(request);
    return { content: requests.length === 1 ? QUESTION : "It is done." };
  } };
  const app = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false, ...options });
  try {
    const asked = await app.run("Please fix the typo in data/east.csv.");
    expect(asked.output).toBe(QUESTION);
    const before = requests.length;
    const confirmed = await app.run("Yes, go ahead.");
    return { requests: requests.slice(before), confirmed };
  } finally { await app.close(); }
}

describe("createOmegaAgent actionFollowThrough", () => {
  it("P2_2C_AGENTS_DEFAULT_STAYS_ON", async () => {
    const { requests, confirmed } = await confirm({});
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.at(-1)).toMatchObject({ role: "user", content: NOTE, metadata: { runtimeContinuation: "action_follow_through" } });
    expect(confirmed.output).toBe("It is done.");
  });

  it("P2_2C_AGENTS_FALSE_TURNS_IT_OFF", async () => {
    const { requests, confirmed } = await confirm({ actionFollowThrough: false });
    expect(requests).toHaveLength(1);
    expect(requests.flatMap((r) => r.messages).some((m) => m.content === NOTE)).toBe(false);
    expect(confirmed.output).toBe("It is done.");
  });

  it("P2_2C_AGENTS_OBJECT_KEEPS_IT_ON", async () => {
    const { requests } = await confirm({ actionFollowThrough: { maxContinuations: 1 } });
    expect(requests).toHaveLength(2);
  });

  it("rejects an invalid continuation count at creation", async () => {
    await expect(createOmegaAgent({ provider: functionModel({ respond: () => "Noted." }),
      workspaceRoot: await workspace(dirs), memory: false, actionFollowThrough: { maxContinuations: -1 } })).rejects.toThrow(RangeError);
  });

  it("P2_2C_AGENTS_BAD_VALUE_THROWS", async () => {
    const provider: ModelProvider = { id: "aft-script", supports: ["text"], async generate() { return { content: "x" }; } };
    await expect(createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false, actionFollowThrough: true as never }))
      .rejects.toThrow("actionFollowThrough must be an object or false.");
  });

  it("P2_2C_AGENTS_FALSE_REACHES_DELEGATED_SPECIALISTS", async () => {
    const seen: { agent: string; options: OmegaRuntimeRunOptions | undefined }[] = [];
    const original = OmegaRuntime.prototype.run;
    vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (this: OmegaRuntime, ...args: Parameters<OmegaRuntime["run"]>) {
      seen.push({ agent: args[0].id, options: args[2] });
      return original.apply(this, args);
    });
    const provider = functionModel({ respond: (request, { call: n }) => agentId(request) === "omega-agents-application"
      ? (n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "prober", task: "Say hello." })] } : "Delegated.")
      : "Hello." });
    const handle = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), memory: false, actionFollowThrough: false,
      delegation: { subagents: [{ name: "prober", description: "Says hello", instructions: "Say hello." }] } });
    try {
      expect((await handle.run("Ask the specialist to say hello.")).status).toBe("completed");
    } finally { await handle.close(); }
    expect(seen.map((run) => run.agent).sort()).toEqual(["omega-agents-application", "prober"]);
    for (const run of seen) expect(run.options?.actionFollowThrough).toBe(false);
  });
});
