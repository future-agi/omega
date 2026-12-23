/** A state-changing call that the pre-write check gives no verdict on. */
import { describe, expect, it } from "vitest";
import { agent, createModelPreWriteAuthorizer, createOmega, InMemoryTraceSink } from "./index.js";
import type { ModelProvider, OmegaPreActionAuthorizationInput, PreWriteVerifyOptions } from "./index.js";

const input = (id: string) => ({ toolName: "save", toolCallId: id, arguments: { a: 1 }, context: { sessionId: "s" }, tool: { name: "save", description: "Saves", inputSchema: {}, mutating: true } }) as unknown as OmegaPreActionAuthorizationInput;
const checker = (reply: string | Error): ModelProvider => ({ id: "check", supports: ["text"], generate: async () => { if (reply instanceof Error) throw reply; return { content: reply }; } });
const authorizer = (reply: string | Error, options: Partial<PreWriteVerifyOptions> = {}) => createModelPreWriteAuthorizer({ provider: checker(reply), ...options });
const NO_VERDICT: readonly (readonly [string, string | Error])[] = [["error", new Error("401 wrong key")], ["empty", " "], ["unreadable", "I am not sure."]];

describe("a write that the check gives no verdict on", () => {
  it.each(NO_VERDICT)("runs by default, and the reason says it ran unchecked (%s)", async (why, reply) => {
    for (const options of [{}, { whenCheckFails: "allow" as const }]) {
      const check = authorizer(reply, options);
      expect(await check.authorize(input("c1"))).toEqual({ allowed: true, reason: `pre-write check ${why} (fail-open): the write ran unchecked`, leaseId: "prewrite:err:c1" });
      expect(check.stats()).toMatchObject({ unchecked: 1, blocked: 0 });
    }
  });

  it.each(NO_VERDICT)("is refused with whenCheckFails \"refuse\", also past the block limits (%s)", async (why, reply) => {
    const check = authorizer(reply, { whenCheckFails: "refuse" });
    for (const id of ["c1", "c2", "c3", "c4"]) {
      expect(await check.authorize(input(id))).toEqual({ allowed: false, reason: `the check before this write gave no verdict (${why}), so the write was not made` });
    }
    expect(check.stats()).toMatchObject({ unchecked: 0, blocked: 4 });
  });

  it.each([
    ["allow", { allowed: true, reason: "pre-write block cap reached", leaseId: "prewrite:cap:c2" }],
    ["refuse", { allowed: false, reason: "the check before this write gave no verdict (the limit of checks is reached), so the write was not made" }]
  ] as const)("past the block limits, %s decides without a check", async (whenCheckFails, decision) => {
    for (const limits of [{ maxBlocksPerCallSignature: 1 }, { maxBlocksPerCallSignature: 9, maxBlocksPerRun: 1 }]) {
      const check = authorizer("BLOCK: ask first", { whenCheckFails, ...limits });
      expect(await check.authorize(input("c1"))).toEqual({ allowed: false, reason: "ask first" });
      expect(await check.authorize(input("c2"))).toEqual(decision);
      expect(check.stats()).toMatchObject({ evaluated: 1, skippedCapReached: 1, unchecked: 0, blocked: whenCheckFails === "refuse" ? 2 : 1 });
    }
  });

  it("follows the verdict when there is one", async () => {
    expect(await authorizer("ALLOW", { whenCheckFails: "refuse" }).authorize(input("c1"))).toMatchObject({ allowed: true, reason: "pre-write check allowed" });
    expect(await authorizer("BLOCK: ask first", { whenCheckFails: "refuse" }).authorize(input("c1"))).toEqual({ allowed: false, reason: "ask first" });
  });

  it("takes only its own, known value", async () => {
    for (const value of ["block", true, null]) expect(() => authorizer("ALLOW", { whenCheckFails: value as never })).toThrow(/whenCheckFails must be "allow" or "refuse"/);
    const inherited = Object.assign(Object.create({ whenCheckFails: "refuse" }) as PreWriteVerifyOptions, { provider: checker("") });
    expect(await createModelPreWriteAuthorizer(inherited).authorize(input("c1"))).toMatchObject({ allowed: true });
  });

  it.each([["allow", 1], ["refuse", 0]] as const)("in a run (%s): the tool ran %i times, and the trace says why", async (whenCheckFails, times) => {
    let ran = 0;
    const save = { name: "save", description: "Saves", inputSchema: { type: "object", properties: {} }, mutating: true, execute: async () => { ran += 1; return "saved"; } };
    let turn = 0;
    const provider: ModelProvider = { id: "scripted", supports: ["text"], generate: async () => (turn += 1) === 1 ? { content: "", toolCalls: [{ id: "c1", name: "save", arguments: {} }] } : { content: "done" } };
    const trace = new InMemoryTraceSink();
    const omega = createOmega({ streaming: "off", trace, providers: [provider], tools: [save], agents: [agent({ id: "a", name: "A", instructions: "Save.", model: "scripted", tools: ["save"] })], preActionAuthorizer: authorizer(new Error("down"), { whenCheckFails }) } as never);
    await omega.runtime.run(omega.getAgent("a"), { input: "go" });
    expect(ran).toBe(times);
    const decided = trace.events.find((event) => event.kind === "tool.preaction.authorized")!.data;
    expect([decided.allowed, String(decided.reason)]).toEqual([times === 1, expect.stringMatching(times === 1 ? /ran unchecked/ : /was not made/)]);
  });
});
