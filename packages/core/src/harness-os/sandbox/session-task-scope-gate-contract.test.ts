import { describe, expect, it } from "vitest";
import { createSessionTaskScope, SESSION_TASK_NOT_DISPATCHED } from "./session-task-scope.js";
import type { WorkspaceTaskContainment } from "./session-workspace.js";

async function deadline<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Gate declaration fixture deadline exceeded.")), 2_000);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function refused(result: WorkspaceTaskContainment): void {
  expect(!result.contained && result.reason === "authority_revoked" && result.containment === "unknown"
    && result.processGroups === 0, "G3 an unconsumed gate cannot certify containment").toBe(true);
}

async function fixture(declared: boolean, behavior: "ignore" | "throw" | "false-success" = "ignore") {
  const commands: string[] = []; let gateChecks = 0;
  const scope = await deadline(createSessionTaskScope({
    workspace: { id: "fixture", providerId: "fixture", rootDir: "/fixture", createdAt: "2026-01-01T00:00:00.000Z" },
    scopeId: "gate-contract", defaultTimeoutMs: 5_000, inspect: async () => {},
    ...(declared ? { controlGate: true as const } : {}),
    execute: async () => { throw new Error("Gate fixture does not execute commands."); },
    // A two-argument legacy control remains assignable. Only an explicit
    // declaration opts into the additional contract; its output is not proof.
    control: behavior === "ignore" ? async (_script, stdin) => {
      commands.push((JSON.parse(stdin) as { action: string }).action);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: true, processGroups: 7 }), truncated: false };
    } : async (_script, stdin, gate) => {
      const action = (JSON.parse(stdin) as { action: string }).action;
      if (gate && behavior === "throw") throw new Error("Gate fixture preparation failed.");
      if (gate && behavior === "false-success") { gateChecks++; gate(); }
      commands.push(action);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: true, processGroups: 7 }), truncated: false };
    },
  }));
  commands.length = 0;
  return { scope, commands, gateChecks: () => gateChecks };
}

describe("explicit task dispatch capability", () => {
  it("G3a", async () => {
    // Use an actual two-argument adapter, not a cooperative gate-aware fixture.
    let commands = 0;
    const scope = await deadline(createSessionTaskScope({
      workspace: { id: "fixture", providerId: "fixture", rootDir: "/fixture", createdAt: "2026-01-01T00:00:00.000Z" },
      scopeId: "gate-contract", defaultTimeoutMs: 5_000, inspect: async () => {},
      execute: async () => { throw new Error("Gate fixture does not execute commands."); },
      control: async (_script, stdin) => {
        if ((JSON.parse(stdin) as { action: string }).action === "contain") commands++;
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: true }), truncated: false };
      },
    }));
    expect(!Object.hasOwn(scope, "containWithAuthority") && scope.containWithAuthority === undefined && commands === 0,
      "G3 legacy controls advertise no guarded capability and cannot be invoked through it").toBe(true);
    const memo = scope.contain(); const plain = await deadline(memo);
    expect(plain.contained && !Object.hasOwn(plain, "containment") && scope.contain() === memo && commands === 1,
      "G3 legacy plain containment retains its receipt and memo").toBe(true);
  });

  it.each([{ id: "G3b", behavior: "ignore" as const }, { id: "G3c", behavior: "throw" as const }])("$id", async row => {
    const f = await fixture(true, row.behavior); let checks = 0;
    const contain = f.scope.containWithAuthority;
    if (!contain) throw new Error("Declared gate fixture lacks the capability.");
    refused(await deadline(contain(() => { checks++; })));
    refused(await deadline(contain(() => { checks++; })));
    expect(checks === 6 && f.gateChecks() === 0, "G3 each attempt checks entry and both inspection boundaries but never mistakes them for gate consumption").toBe(true);
    expect(f.commands.length === (row.behavior === "ignore" ? 2 : 0), "G3 unconsumed attempts never create a success memo").toBe(true);
    const memo = f.scope.contain(); const plain = await deadline(memo);
    expect(plain.contained && !Object.hasOwn(plain, "containment") && f.scope.contain() === memo
      && f.commands.length === (row.behavior === "ignore" ? 3 : 1), "G3 plain containment remains independent after declaration violations").toBe(true);
  });

  it("G3d", async () => {
    const f = await fixture(true, "false-success"); let checks = 0;
    const contain = f.scope.containWithAuthority;
    if (!contain) throw new Error("Declared gate fixture lacks the capability.");
    refused(await deadline(contain(() => { if (++checks === 4) throw undefined; })));
    expect(checks === 4 && f.gateChecks() === 1, "G3 consuming a refused gate cannot turn adapter success into proof").toBe(true);
    expect((await deadline(f.scope.contain())).contained && f.commands.length === 2,
      "G3 ignoring a false gate never publishes a memo").toBe(true);
  });

  it("G3e", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "controlGate");
    try {
      Object.defineProperty(Object.prototype, "controlGate", { configurable: true, value: true });
      const f = await fixture(false);
      expect(!Object.hasOwn(f.scope, "containWithAuthority"), "G3 a polluted prototype cannot declare dispatch capability").toBe(true);
      expect((await deadline(f.scope.contain())).contained, "G3 prototype pollution does not disable ordinary containment").toBe(true);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "controlGate", previous);
      else Reflect.deleteProperty(Object.prototype, "controlGate");
    }
  });

  it("G3f", async () => {
    const retained: { gate?: () => boolean } = {}; let calls = 0;
    const scope = await deadline(createSessionTaskScope({
      workspace: { id: "fixture", providerId: "fixture", rootDir: "/fixture", createdAt: "2026-01-01T00:00:00.000Z" },
      scopeId: "gate-contract", defaultTimeoutMs: 5_000, inspect: async () => {}, controlGate: true,
      execute: async () => { throw new Error("Gate fixture does not execute commands."); },
      control: async (_script, _stdin, gate) => {
        if (gate) { retained.gate = gate; return SESSION_TASK_NOT_DISPATCHED; }
        calls++;
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, fenced: false, contained: true }), truncated: false };
      },
    }));
    const contain = scope.containWithAuthority;
    if (!contain) throw new Error("Declared gate fixture lacks the capability.");
    refused(await deadline(contain(() => {})));
    expect(retained.gate !== undefined && retained.gate() === false, "G3 a retained gate cannot authorize dispatch after its invocation finishes").toBe(true);
    expect((await deadline(scope.contain())).contained && calls === 2, "G3 a late gate does not poison the ordinary memo").toBe(true);
  });
});
