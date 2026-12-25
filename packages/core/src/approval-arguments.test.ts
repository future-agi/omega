import { describe, expect, it } from "vitest";
import {
  approvalEditedArguments,
  approvalEditedResult,
  changedArgumentKeys,
  editedArgumentsProblem,
  editedCallMessage,
  settleApprovalDecision
} from "./approval-arguments.js";
import type { JsonObject, ToolApprovalDecision, ToolDefinition } from "./types.js";

const tool = {
  name: "deploy",
  description: "Deploy a version.",
  inputSchema: {
    type: "object",
    properties: { version: { type: "string" }, replicas: { type: "number" } },
    required: ["version"],
    additionalProperties: false
  },
  execute: () => ({})
} as unknown as ToolDefinition;

describe("approval edits: what the runtime accepts from an approver", () => {
  const original: JsonObject = { version: "1.0", replicas: 2 };

  it("a refusal, a plain approval and an unchanged copy are not edits", () => {
    expect(approvalEditedArguments(original, { approved: false, arguments: { version: "2" } })).toBeUndefined();
    expect(approvalEditedArguments(original, { approved: true })).toBeUndefined();
    expect(approvalEditedArguments(original, { approved: true, arguments: { replicas: 2, version: "1.0" } })).toBeUndefined();
  });

  it("an edit is returned as a copy, so a handler mutating its decision later cannot change the call", () => {
    const decision = { approved: true, arguments: { version: "2", replicas: 3 } as JsonObject };
    const edited = approvalEditedArguments(original, decision)!;
    decision.arguments.version = "evil";
    expect(edited).toEqual({ version: "2", replicas: 3 });
  });

  it("a valid edit settles to an approval carrying the edit, with only key names in the trace", () => {
    const settled = settleApprovalDecision(tool, original, { approved: true, reviewerId: "r", arguments: { version: "secret-value-9", replicas: 2 } });
    expect(settled.resolved).toMatchObject({ approved: true, reviewerId: "r", arguments: { version: "secret-value-9" } });
    expect(settled.editTrace).toEqual({ argumentsEdited: true, changedArgumentKeys: ["version"] });
    expect(JSON.stringify(settled.editTrace)).not.toContain("secret-value-9");
    expect(settled.editDetail).toEqual({ originalArguments: original, arguments: { version: "secret-value-9", replicas: 2 } });
  });

  it("an edit that breaks the schema turns the approval into a refusal that names the problem and never carries the edit", () => {
    for (const bad of [{ replicas: 1 }, { version: 5 }, { version: "1", extra: true }] as JsonObject[]) {
      const settled = settleApprovalDecision(tool, original, { approved: true, arguments: bad });
      expect(settled.resolved.approved, JSON.stringify(bad)).toBe(false);
      expect(settled.resolved.arguments).toBeUndefined();
      expect(settled.resolved.reason).toMatch(/do not match the tool's input schema/);
      expect(settled.editTrace).toMatchObject({ editRejected: true });
    }
  });

  it("a non-object edit (array, null, string) is refused, not run", () => {
    for (const bad of [[], null, "x", 3]) {
      const settled = settleApprovalDecision(tool, original, { approved: true, arguments: bad as never });
      expect(settled.resolved.approved, String(bad)).toBe(false);
      expect(settled.resolved.reason).toMatch(/not a JSON object/);
    }
  });

  it("a refusal keeps its reason and metadata and ignores any edit", () => {
    const settled = settleApprovalDecision(tool, original, { approved: false, reason: "no", metadata: { a: 1 }, arguments: { version: "2" } });
    expect(settled.resolved).toEqual({ approved: false, reason: "no", metadata: { a: 1 } });
    expect(settled.editTrace).toEqual({});
    expect(settled.editDetail).toBeUndefined();
  });

  it("an unknown tool has no schema to fail, but a non-object is still refused", () => {
    expect(editedArgumentsProblem(undefined, { anything: 1 })).toBeUndefined();
    expect(editedArgumentsProblem(undefined, [] as never)).toMatch(/not a JSON object/);
  });

  it("changedArgumentKeys reports added, removed and changed keys, sorted, and not equal-by-value keys", () => {
    expect(changedArgumentKeys({ a: 1, b: { x: 1, y: 2 }, c: 3 }, { b: { y: 2, x: 1 }, c: 4, d: 5 })).toEqual(["a", "c", "d"]);
    expect(changedArgumentKeys({}, {})).toEqual([]);
  });

  it("property: keys changed by a random edit are exactly the keys whose values differ", () => {
    let seed = 7;
    const rnd = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const keys = ["a", "b", "c", "d", "e"];
    for (let i = 0; i < 200; i++) {
      const a: JsonObject = {};
      const b: JsonObject = {};
      for (const k of keys) {
        if (rnd() < 0.6) a[k] = Math.floor(rnd() * 3);
        if (rnd() < 0.6) b[k] = Math.floor(rnd() * 3);
      }
      const expected = keys.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      expect(changedArgumentKeys(a, b)).toEqual(expected);
    }
  });

  it("the result and the model message describe the edited call", () => {
    const result = approvalEditedResult({ callId: "c", name: "deploy", ok: true, output: {} } as never, original, { approved: true, arguments: { version: "2", replicas: 2 }, reviewerId: "r" });
    expect(result.metadata).toMatchObject({ approval: { required: true, approved: true, argumentsEdited: true, changedArgumentKeys: ["version"], reviewerId: "r" } });
    expect(editedCallMessage({ version: "2" }, "ok", "typo")).toEqual({ approval: "edited", reason: "typo", arguments: { version: "2" }, result: "ok" });
  });
});

describe("approval responses: validation without trace payloads", () => {
  const original: JsonObject = { version: "1.0", replicas: 2 };
  const response = "Use the existing deployment instead.";
  type ResponseDecision = ToolApprovalDecision & { readonly response?: string };
  const settle = (decision: unknown) => settleApprovalDecision(tool, original, decision as ToolApprovalDecision);
  const value = (decision: ToolApprovalDecision) => (decision as ResponseDecision).response;

  it("preserves a valid response verbatim without adding it to editTrace or editDetail", () => {
    const text = `  ${response}\n`;
    const settled = settle({ approved: false, response: text, reviewerId: "reviewer-1" });
    expect(value(settled.resolved)).toBe(text);
    expect(settled.resolved).toMatchObject({ approved: false, reviewerId: "reviewer-1" });
    expect(settled.resolved.arguments).toBeUndefined();
    expect(settled.editTrace).toEqual({});
    expect(settled.editDetail).toBeUndefined();
    expect(JSON.stringify(settled.editTrace)).not.toContain(response);
  });

  it("rejects a response unless approved is exactly false", () => {
    for (const approved of [true, undefined, null, 0, "false"]) {
      const settled = settle({ approved, response });
      expect(settled.resolved.approved).toBe(false);
      expect(value(settled.resolved)).toBeUndefined();
      expect(settled.resolved.reason).toMatch(/response.*approved: false/i);
      expect(JSON.stringify(settled)).not.toContain(response);
    }
  });

  it("rejects response plus arguments even for an unchanged or undefined edit", () => {
    for (const args of [{ version: "2" }, original, undefined]) {
      const settled = settle({ approved: false, response, arguments: args });
      expect(value(settled.resolved)).toBeUndefined();
      expect(settled.resolved.arguments).toBeUndefined();
      expect(settled.resolved.reason).toMatch(/response.*arguments/i);
      expect(settled.editTrace).toEqual({});
      expect(settled.editDetail).toBeUndefined();
    }
  });

  it("rejects empty, blank and non-string responses with value-free errors", () => {
    for (const bad of ["", " \n\t", 42, null, undefined, {}, [], new String(response)]) {
      const settled = settle({ approved: false, response: bad });
      expect(settled.resolved.approved).toBe(false);
      expect(value(settled.resolved)).toBeUndefined();
      expect(settled.resolved.reason).toMatch(/response.*non-empty string/i);
      expect(JSON.stringify(settled)).not.toContain(response);
    }
  });

  it("accepts exactly 16 KiB of UTF-8 response text", () => {
    for (const text of ["a".repeat(16 * 1024), "é".repeat(8 * 1024), "\u{1f600}".repeat(4 * 1024)]) {
      expect(value(settle({ approved: false, response: text }).resolved)).toBe(text);
    }
  });

  it("rejects responses over 16 KiB measured as UTF-8 bytes rather than string length", () => {
    for (const text of ["a".repeat(16 * 1024 + 1), "é".repeat(8 * 1024) + "a", "\u{1f600}".repeat(4 * 1024) + "a"]) {
      const settled = settle({ approved: false, response: text });
      expect(value(settled.resolved)).toBeUndefined();
      expect(settled.resolved.reason).toMatch(/response.*16 KiB.*UTF-8/i);
      expect(settled.editTrace).toEqual({});
    }
  });

  it("reads response descriptors from class, base and transparent proxy decisions", () => {
    class Decision {
      readonly approved = false;
      get response() { return response; }
    }
    for (const decision of [new Decision(), Object.create({ approved: false, response }), new Proxy({ approved: false, response }, {})]) {
      expect(value(settle(decision).resolved)).toBe(response);
    }
  });

  it("ignores a response held only by Object.prototype", () => {
    const before = Object.getOwnPropertyDescriptor(Object.prototype, "response");
    Object.defineProperty(Object.prototype, "response", { value: response, configurable: true });
    try {
      const settled = settle({ approved: true });
      expect(settled.resolved.approved).toBe(true);
      expect(Object.hasOwn(settled.resolved, "response")).toBe(false);
    } finally {
      if (before === undefined) Reflect.deleteProperty(Object.prototype, "response");
      else Object.defineProperty(Object.prototype, "response", before);
    }
  });

  it("rejects a response supplied only through a proxy get trap without echoing it", () => {
    const decision = new Proxy({ approved: true }, { get: (target, key, receiver) => key === "response" ? response : Reflect.get(target, key, receiver) });
    const settled = settle(decision);
    expect(settled.resolved.approved).toBe(false);
    expect(value(settled.resolved)).toBeUndefined();
    expect(settled.resolved.reason).toMatch(/response.*get trap/i);
    expect(JSON.stringify(settled)).not.toContain(response);
  });

  it("rejects a response when arguments exist only through a proxy get trap", () => {
    const decision = new Proxy({ approved: false, response }, { get: (target, key, receiver) => key === "arguments" ? { version: "2" } : Reflect.get(target, key, receiver) });
    const settled = settle(decision);
    expect(value(settled.resolved)).toBeUndefined();
    expect(settled.resolved.reason).toMatch(/arguments.*get trap/i);
  });
});

describe("reviewer result", () => {
  const toolWithOutput = {
    ...(tool as unknown as Record<string, unknown>),
    annotations: { outputSchema: { type: "object", properties: { deployed: { type: "boolean" } }, required: ["deployed"], additionalProperties: false } }
  } as unknown as ToolDefinition;
  const original: JsonObject = { version: "1.0" };
  type ResultDecision = ToolApprovalDecision & { readonly result?: unknown; readonly response?: string };
  const settle = (decision: ResultDecision, forTool: ToolDefinition = tool) => settleApprovalDecision(forTool, original, decision as ToolApprovalDecision);

  it("keeps a structured result on approved:false", () => {
    const settled = settle({ approved: false, reviewerId: "r", result: { deployed: false, note: "frozen" } });
    expect(settled.resolved).toEqual({ approved: false, reviewerId: "r", result: { deployed: false, note: "frozen" } });
  });

  it("copies the result", () => {
    const result = { deployed: false, note: "frozen" };
    const settled = settle({ approved: false, result });
    result.note = "changed";
    expect((settled.resolved as ResultDecision).result).toEqual({ deployed: false, note: "frozen" });
  });

  it("refuses approved:true plus result", () => {
    const settled = settle({ approved: true, result: { deployed: true } });
    expect(settled.resolved.approved).toBe(false);
    expect(settled.resolved.reason).toBe("A reviewer result requires approved: false.");
  });

  it("refuses result plus arguments", () => {
    const settled = settle({ approved: false, result: {}, arguments: { version: "3" } });
    expect(settled.resolved.reason).toBe("A reviewer result cannot include arguments.");
    expect(settled.resolved).not.toHaveProperty("arguments");
    expect(settled.resolved).not.toHaveProperty("result");
  });

  it("refuses result plus response", () => {
    const settled = settle({ approved: false, result: {}, response: "x" });
    expect(settled.resolved.reason).toBe("A decision cannot carry both a reviewer response and a result.");
    expect(settled.resolved).not.toHaveProperty("response");
  });

  it("refuses a result over 16 KiB", () => {
    const settled = settle({ approved: false, result: { note: "a".repeat(17 * 1024) } });
    expect(settled.resolved.reason).toBe("A reviewer result exceeds the 16 KiB UTF-8 limit.");
  });

  it("refuses non-JSON results", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const result of [{ n: Number.NaN }, { f: () => 1 }, cyclic]) {
      expect(settle({ approved: false, result }).resolved.reason).toBe("A reviewer result must be a JSON value.");
    }
  });

  it("refuses a result that fails the tool's outputSchema without echoing the value", () => {
    const settled = settle({ approved: false, result: { deployed: "yes" } }, toolWithOutput);
    expect(settled.resolved.reason).toMatch(/^A reviewer result does not match the tool's outputSchema/);
    expect(settled.resolved.reason).not.toContain("yes");
  });
});

describe("approval answers that are not booleans", () => {
  const original: JsonObject = { version: "1.0" };
  const settle = (approved: unknown, rest: object = {}) =>
    settleApprovalDecision(tool, original, { approved, ...rest } as unknown as ToolApprovalDecision).resolved;

  it("a no in words refuses the call and keeps the reviewer's own reason", () => {
    for (const no of ["false", "FALSE", " no ", "n", "0", "off", "denied", "rejected", "null", "undefined", "", " "]) {
      expect(settle(no).approved, JSON.stringify(no)).toBeFalsy();
      expect(settle(no, { reason: "Too much." }).reason).toBe("Too much.");
    }
    for (const no of [false, 0, null, undefined]) expect(settle(no).approved, String(no)).toBeFalsy();
  });

  it("a yes in words still approves, as it did", () => {
    for (const yes of [true, 1, "true", "True", "1", "yes", "y", "on", "ok", "approve", "approved", "allow", "accepted"]) {
      expect(settle(yes).approved, JSON.stringify(yes)).toBe(true);
    }
  });

  it("anything else refuses the call and says what to return, without repeating the value", () => {
    for (const unclear of ["later-9x", 2, {}, [], { yes: true }]) {
      const settled = settle(unclear, { reason: "See the note." });
      expect(settled.approved, JSON.stringify(unclear)).toBe(false);
      expect(settled.reason).toBe(
        "The approval handler answered neither yes nor no, so the call does not run. Return approved: true or approved: false. The handler's reason: See the note."
      );
    }
  });

  it("an edit that comes with a yes in words is the call that runs, never the model's arguments", () => {
    expect(settle("true", { arguments: { version: "2" } })).toMatchObject({ approved: true, arguments: { version: "2" } });
    expect(settle("yes", { arguments: { version: 2 } })).toMatchObject({ approved: false, reason: expect.stringContaining("do not match the tool's input schema") });
    expect(settle("no", { arguments: { version: "2" } }).arguments).toBeUndefined();
  });

  it("a yes in words does not run the call when only a Proxy's get trap answers the edit", () => {
    const decision = new Proxy({ approved: "yes" }, { get: (target, key, receiver) => key === "arguments" ? { version: "2" } : Reflect.get(target, key, receiver) as unknown });
    const settled = settleApprovalDecision(tool, original, decision as unknown as ToolApprovalDecision).resolved;
    expect(settled.approved).toBe(false);
    expect(settled.reason).toMatch(/arguments.*get trap/i);
  });

  it("a handler that returned no decision object stops with what to return", () => {
    for (const [returned, words] of [[true, "a boolean"], ["yes", "a string"], [undefined, "nothing"], [null, "null"]] as const) {
      expect(() => settleApprovalDecision(tool, original, returned as never)).toThrow(new TypeError(
        `The approval handler returned ${words} for deploy, so the tool did not run. Return an object: { approved: true } or { approved: false }, with an optional reason.`
      ));
    }
  });
});
