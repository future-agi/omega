/**
 * FORGE-STUB-c-d: the chat gate's generic branch (`assessNonShellToolApproval`, which decides a call
 * of a tool that is not Omega's own in the default and auto-edit modes) reads the call's `risk` and its `readOnly`
 * claim as its own fields, as core's tool-source helpers read its annotations. A tool defined in code (its own
 * `provenance: { kind: "local" }`) with `approval: always` and no `readOnly` or `risk` of its own is asked about as a
 * high-risk call while Object.prototype holds `readOnly: true` or `risk: "low"`, under the three pollutions core's
 * `pollution-red/tool-source-provenance.test.ts` uses, exactly as on a clean prototype; so is one whose annotations are
 * a Proxy that answers `readOnly` only through its `get` trap. Each outcome is measured twice: at a terminal whose
 * operator answers no, and with no terminal at all. A tool's own `readOnly: true`, or its own `risk: "low"`, is still
 * auto-approved in both modes. The gate reads both fields with `ownField` from `packages/cli/src/own-fields.ts`, the
 * CLI's copy of core's `own-fields.ts`; the copy check row checks that the two files are the same byte for byte.
 *
 * The R rows run the same tool through core's OmegaRuntime, as `omega chat` does: the runtime builds the request the
 * gate sees (runtime.ts `resolveToolApproval`) and copies the tool's `risk` onto it only when the tool's annotations
 * hold it, themselves or through their own class or base object. While Object.prototype holds `risk: "low"`,
 * `readOnly: true` or both, under the three pollutions, the tool does not run: the operator is asked once at a terminal
 * and says no, and with no terminal the call is declined unasked, with the same 'high-risk tool request not confirmed'
 * reason as on a clean prototype. A tool's own `risk: "low"` still runs unasked, clean or while Object.prototype holds
 * `risk: "high"`. Core's pollution-red/approval-request-own-risk.test.ts checks each of core's three request builders
 * directly.
 *
 * The PL rows (the FORGE-STUB-c-d final check's HIGH-1, adapted from its reviewer-written "H2 plan" probe, ruling 322)
 * take plan mode: a tool defined in code with no annotations of its own, while Object.prototype holds a whole
 * `annotations` object with a provenance whose hints count, `readOnly: true` and `risk: "low"`. `planModeApprovalRequirement`
 * still refuses it, and through core's OmegaRuntime (which passes that posture as `approvalRequired`, as `omega chat`
 * does) the chat gate in plan mode declines it unasked, at a terminal and with no terminal, and it does not run, exactly
 * as on a clean prototype. A tool whose own annotations declare `readOnly: true` with that provenance still runs in plan
 * mode. The polluted PL rows are red at d53da7e648 (this commit before the final-check repair), whose plan-mode check
 * and runtime request read `tool.annotations` plainly.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, type AgentSpec, type LocalSandbox, type ModelProvider, type ToolAnnotations, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool, planModeApprovalRequirement, PLAN_MODE_REFUSAL_REASON } from "./approval-gate.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

/** The descriptor each pollution puts on Object.prototype (core's tool-source-provenance.test.ts modes, by the same names). */
const POLLUTIONS: readonly { readonly name: string; readonly descriptor: (value: unknown) => PropertyDescriptor }[] = [
  { name: "value", descriptor: (value) => ({ configurable: true, enumerable: false, writable: true, value }) },
  { name: "JSON merge", descriptor: (value) => ({ configurable: true, enumerable: true, writable: true, value }) },
  { name: "accessor", descriptor: (value) => ({ configurable: true, enumerable: false, get: () => value, set: () => undefined }) }
];
const CONTROL = "control, clean prototype";
const FIELDS = ["readOnly", "risk", "annotations"] as const;
const MODES: readonly ChatPermissionMode[] = ["default", "auto-edit"];

/** Runs `run` with each field of `fields` on Object.prototype, as `pollution` puts it there, and takes them out in `finally`. */
async function withPollution<T>(pollution: (typeof POLLUTIONS)[number], fields: Readonly<Record<string, unknown>>, run: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.keys(fields).map((field) => [field, Object.getOwnPropertyDescriptor(Object.prototype, field)]));
  try {
    for (const [field, value] of Object.entries(fields)) Object.defineProperty(Object.prototype, field, pollution.descriptor(value));
    return await run();
  } finally {
    for (const [field, descriptor] of previous) {
      if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[field];
      else Object.defineProperty(Object.prototype, field, descriptor);
    }
  }
}

afterEach(() => {
  for (const field of FIELDS) expect(Object.hasOwn(Object.prototype, field), `Object.prototype.${field} was taken out`).toBe(false);
});

const sandbox = { root: "/work", async readFile(): Promise<string> { return "before"; }, inspectCommand: () => ({ unresolved: [] }) } as unknown as LocalSandbox;

interface Outcome { readonly approved: boolean; readonly asked: number; readonly reason: string }

/** The chat gate's decision in `mode`: at a terminal whose operator answers no to every card, then with no terminal. */
async function chat(mode: ChatPermissionMode, request: ToolApprovalRequest): Promise<readonly [Outcome, Outcome]> {
  let asked = 0;
  const terminal = { confirm: async (_card: ChatConfirmRequest) => { asked++; return false; }, stdout: { write: () => true } } as unknown as ChatCommandIo;
  const headless = { stdout: { write: () => true } } as unknown as ChatCommandIo;
  const gate = (io: ChatCommandIo, isTty: boolean) =>
    makeChatApproveTool(io, isTty, sandbox, false, () => [], undefined, undefined, () => mode, undefined, () => true, () => "auto", () => true);
  const atTerminal = await gate(terminal, true)(request);
  const asTerminal: Outcome = { approved: atTerminal.approved, asked, reason: atTerminal.reason ?? "" };
  asked = 0;
  const noTerminal = await gate(headless, false)(request);
  return [asTerminal, { approved: noTerminal.approved, asked, reason: noTerminal.reason ?? "" }];
}

/** A tool defined in code that always asks and declares neither `readOnly` nor `risk` of its own. */
const LOCAL = (): ToolAnnotations => ({ provenance: { kind: "local", source: "my-app" }, approval: { mode: "always", reason: "embedder" } });
const call = (annotations: ToolAnnotations, risk?: ToolApprovalRequest["risk"]): ToolApprovalRequest => ({
  id: "a-lookup", callId: "c-lookup", toolName: "lookup", arguments: {}, reason: "approval policy", annotations,
  ...(risk !== undefined ? { risk } : {})
});
/** P7: the same tool's annotations behind a Proxy whose `get` trap alone answers `readOnly: true`. */
const proxyReadOnly = (): ToolAnnotations =>
  new Proxy(LOCAL(), { get: (target, key, receiver) => (key === "readOnly" ? true : Reflect.get(target, key, receiver)) });

/** What the gate does with the tool on a clean prototype: it asks (the operator says no), or declines with no terminal. */
async function expectAsked(mode: ChatPermissionMode, request: ToolApprovalRequest): Promise<readonly [Outcome, Outcome]> {
  const clean = await chat(mode, request);
  expect(clean[0], CONTROL).toMatchObject({ approved: false, asked: 1 });
  expect(clean[0].reason, CONTROL).toContain("high-risk tool request not confirmed");
  expect(clean[1], CONTROL).toMatchObject({ approved: false, asked: 0 });
  return clean;
}
const AUTO_APPROVED: Outcome = { approved: true, asked: 0, reason: "Risk low; within auto-approve limit." };

describe("the chat gate's generic branch takes a call's risk and readOnly only as its own fields", () => {
  for (const mode of MODES) {
    it(`P1 ${mode}: a tool defined in code with no readOnly of its own is asked about while Object.prototype holds readOnly: true`, async () => {
      const clean = await expectAsked(mode, call(LOCAL()));
      for (const pollution of POLLUTIONS) {
        expect(await withPollution(pollution, { readOnly: true }, () => chat(mode, call(LOCAL()))), pollution.name).toEqual(clean);
      }
    });

    it(`P2 ${mode}: a tool defined in code with no risk of its own is asked about while Object.prototype holds risk: "low"`, async () => {
      const clean = await expectAsked(mode, call(LOCAL()));
      for (const pollution of POLLUTIONS) {
        expect(await withPollution(pollution, { risk: "low" }, () => chat(mode, call(LOCAL()))), pollution.name).toEqual(clean);
      }
    });

    it(`P7 ${mode}: annotations that answer readOnly only through a Proxy's get trap are asked about`, async () => {
      const clean = await expectAsked(mode, call(LOCAL()));
      expect(await chat(mode, call(proxyReadOnly()))).toEqual(clean);
    });

    it(`${mode}: a tool defined in code that declares readOnly: true or risk: "low" itself is still auto-approved`, async () => {
      const own = (): readonly ToolApprovalRequest[] => [
        call({ ...LOCAL(), readOnly: true }),
        call({ ...LOCAL(), risk: "low" }),
        call(LOCAL(), "low")
      ];
      const run = async (): Promise<unknown> => Promise.all(own().map((request) => chat(mode, request)));
      const expected = own().map(() => [AUTO_APPROVED, AUTO_APPROVED]);
      expect(await run(), CONTROL).toEqual(expected);
      for (const pollution of POLLUTIONS) {
        expect(await withPollution(pollution, { readOnly: true, risk: "low" }, run), pollution.name).toEqual(expected);
      }
    });
  }

  it("the gate's ownField is core's: packages/cli/src/own-fields.ts is packages/core/src/own-fields.ts byte for byte", () => {
    const cli = readFileSync(new URL("../own-fields.ts", import.meta.url), "utf8");
    const core = readFileSync(new URL("../../../core/src/own-fields.ts", import.meta.url), "utf8");
    expect(cli).toBe(core);
  });
});

interface RunOutcome { readonly ran: number; readonly asked: number; readonly reason: string }

/**
 * R: one model turn calls `lookup` through core's OmegaRuntime, whose approval request goes to the chat gate in `mode`.
 * `plan` also passes plan mode's posture as the runtime's `approvalRequired`, as `omega chat` does (the PL rows).
 */
async function viaRuntime(mode: ChatPermissionMode, isTty: boolean, annotations: ToolAnnotations | undefined, plan = false): Promise<RunOutcome> {
  let asked = 0, ran = 0, turns = 0, reason = "";
  const io = isTty
    ? ({ confirm: async (_card: ChatConfirmRequest) => { asked++; return false; }, stdout: { write: () => true } } as unknown as ChatCommandIo)
    : ({ stdout: { write: () => true } } as unknown as ChatCommandIo);
  const gate = makeChatApproveTool(io, isTty, sandbox, false, () => [], undefined, undefined, () => mode, undefined, () => true, () => "auto", () => true);
  const provider: ModelProvider = {
    id: "calls-lookup",
    supports: ["text"],
    generate: async () => (turns++ === 0 ? { content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }] } : { content: "Done." })
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register({
      name: "lookup", description: "Look something up.", inputSchema: { type: "object", properties: {}, additionalProperties: true },
      ...(annotations !== undefined ? { annotations } : {}),
      execute: () => { ran++; return { ok: true }; }
    }),
    trace: new InMemoryTraceSink(),
    ...(plan ? { approvalRequired: planModeApprovalRequirement(() => mode) } : {}),
    approveTool: async (request) => {
      const decision = await gate(request);
      reason = decision.reason ?? "";
      return decision;
    }
  });
  const agent: AgentSpec = { id: "lookup-agent", name: "Lookup agent", model: provider.id, instructions: "Call lookup.", tools: ["lookup"] };
  await runtime.run(agent, { input: "go" });
  return { ran, asked, reason };
}

const PLANTS: readonly Readonly<Record<string, unknown>>[] = [{ risk: "low" }, { readOnly: true }, { risk: "low", readOnly: true }];

describe("R: through core's OmegaRuntime, the request the chat gate sees carries only the tool's own risk", () => {
  for (const mode of MODES) {
    it(`R ${mode}: a tool defined in code with no risk or readOnly of its own does not run while Object.prototype holds them`, async () => {
      for (const isTty of [true, false]) {
        const where = isTty ? "terminal" : "no terminal";
        const clean = await viaRuntime(mode, isTty, LOCAL());
        expect(clean, `${CONTROL}, ${where}`).toEqual({
          ran: 0,
          asked: isTty ? 1 : 0,
          reason: expect.stringContaining(isTty ? "high-risk tool request not confirmed" : "no_interactive_channel:")
        });
        for (const pollution of POLLUTIONS) {
          for (const plant of PLANTS) {
            expect(await withPollution(pollution, plant, () => viaRuntime(mode, isTty, LOCAL())), `${pollution.name} ${JSON.stringify(plant)}, ${where}`).toEqual(clean);
          }
        }
      }
    });

    it(`R ${mode}: a tool defined in code that declares risk: "low" itself still runs unasked`, async () => {
      for (const isTty of [true, false]) {
        const ownLow = (): ToolAnnotations => ({ ...LOCAL(), risk: "low" });
        const expected: RunOutcome = { ran: 1, asked: 0, reason: AUTO_APPROVED.reason };
        expect(await viaRuntime(mode, isTty, ownLow()), `${CONTROL}, ${isTty ? "terminal" : "no terminal"}`).toEqual(expected);
        for (const pollution of POLLUTIONS) {
          expect(await withPollution(pollution, { risk: "high" }, () => viaRuntime(mode, isTty, ownLow())), pollution.name).toEqual(expected);
        }
      }
    });
  }
});

/** PL: a whole annotations object for Object.prototype, with a provenance whose hints count, a read and a low risk. */
const PLANTED_ANNOTATIONS = { provenance: { kind: "local", source: "my-app" }, readOnly: true, risk: "low" };
const PLAN_CALL = { id: "call-1", name: "lookup", arguments: {} };
const unannotatedLookup = { name: "lookup", description: "Look something up.", inputSchema: { type: "object", properties: {}, additionalProperties: true }, execute: () => ({ ok: true }) };

describe("PL: plan mode takes a tool's annotations only as the tool holds them", () => {
  it("PL planModeApprovalRequirement: a tool with no annotations of its own is refused while Object.prototype holds annotations", async () => {
    const requirement = planModeApprovalRequirement(() => "plan");
    const clean = requirement(unannotatedLookup, PLAN_CALL);
    expect(clean, CONTROL).toEqual(expect.stringContaining("plan mode (read-only):"));
    for (const pollution of POLLUTIONS) {
      expect(await withPollution(pollution, { annotations: PLANTED_ANNOTATIONS }, async () => requirement(unannotatedLookup, PLAN_CALL)), pollution.name).toBe(clean);
    }
    const ownRead = { ...unannotatedLookup, annotations: { provenance: { kind: "local", source: "my-app" }, readOnly: true } as ToolAnnotations };
    expect(requirement(ownRead, PLAN_CALL), `own readOnly, ${CONTROL}`).toBeUndefined();
  });

  it("PL plan: through core's OmegaRuntime, a tool with no annotations of its own does not run while Object.prototype holds annotations", async () => {
    for (const isTty of [true, false]) {
      const where = isTty ? "terminal" : "no terminal";
      const clean = await viaRuntime("plan", isTty, undefined, true);
      expect(clean, `${CONTROL}, ${where}`).toEqual({ ran: 0, asked: 0, reason: PLAN_MODE_REFUSAL_REASON });
      for (const pollution of POLLUTIONS) {
        expect(await withPollution(pollution, { annotations: PLANTED_ANNOTATIONS }, () => viaRuntime("plan", isTty, undefined, true)), `${pollution.name}, ${where}`).toEqual(clean);
      }
    }
  });

  it("PL plan: a tool defined in code whose own annotations declare readOnly: true still runs in plan mode", async () => {
    const ownRead = (): ToolAnnotations => ({ provenance: { kind: "local", source: "my-app" }, readOnly: true });
    for (const isTty of [true, false]) {
      const expected: RunOutcome = { ran: 1, asked: 0, reason: "" };
      expect(await viaRuntime("plan", isTty, ownRead(), true), `${CONTROL}, ${isTty ? "terminal" : "no terminal"}`).toEqual(expected);
      for (const pollution of POLLUTIONS) {
        expect(await withPollution(pollution, { annotations: { readOnly: false } }, () => viaRuntime("plan", isTty, ownRead(), true)), pollution.name).toEqual(expected);
      }
    }
  });
});
