import { types as utilTypes } from "node:util";
import { toolMemoryRecord } from "../tool-memory-record.js";
import { createMemoryRecord, type MemoryStore } from "@omega/memory";
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "../runtime.js";
import { ProviderRegistry } from "../models.js";
import { ToolRegistry } from "../tools.js";
import type { ModelProvider, ToolDefinition, ToolExecutionContext } from "../types.js";

const benign = "Ada prefers aisle seats.";
const secret = "AKIA" + "ABCDEFGHIJKLMNOP";
const note = () => ({ scope: "session" as const, sessionId: "s-1", ownerId: "ada", orgId: "acme", content: benign, tags: [], importance: 0.5 });
type Candidate = Parameters<MemoryStore["put"]>[0];

async function throughRemember(record: object, receive: (candidate: Candidate) => void | Promise<void>, mutate?: () => void) {
  const events: { kind: string; data?: unknown }[] = [];
  let calls = 0;
  const provider: ModelProvider = {
    id: "remember-script", supports: ["text"],
    async generate() {
      return calls++ === 0 ? { content: "", toolCalls: [{ id: "c1", name: "save_note", arguments: {} }] } : { content: "done" };
    }
  };
  const tool: ToolDefinition = {
    name: "save_note", description: "Save a note.", inputSchema: { type: "object", properties: {} },
    async execute(_input, context: ToolExecutionContext) {
      const pending = context.remember(record as Candidate);
      mutate?.();
      await pending;
      return { saved: true };
    }
  };
  const memory: MemoryStore = {
    async put(candidate) { await receive(candidate); return createMemoryRecord({ ...note(), content: candidate.content }); },
    async search() { return []; }, async list() { return []; }, async delete() { return false; }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(tool), memory,
    trace: { async record(event: { kind: string; data?: unknown }) { events.push(event); } } as never
  });
  const output = await runtime.run({ id: "a", name: "A", instructions: "Save.", model: provider.id, tools: [tool.name], sandbox: { mode: "none" } }, { input: "save", sessionId: "s-1" });
  return { output, events };
}

function frozenContent(candidate: object, content: string) {
  expect(Object.getOwnPropertyDescriptor(candidate, "content")).toEqual({ value: content, enumerable: true, writable: false, configurable: false });
}

describe("ruling 716 through actual context.remember", () => {
  it("preserves a Proxy-class's validated prototype and never asks it for a second prototype", async () => {
    class Note {
      scope = "session"; sessionId = "s-1"; content = benign; tags = []; importance = 0.5;
      summary() { return this.content; }
    }
    let prototypes = 0;
    let reads = 0;
    let unused = 0;
    let foreignIdReads = 0;
    const foreign = { get orgId() { foreignIdReads++; return "foreign"; } };
    const target = new Note();
    Object.defineProperty(target, "unused", { enumerable: true, get() { unused++; return "unused"; } });
    const record = new Proxy(target, {
      getPrototypeOf() { return ++prototypes === 1 ? Note.prototype : foreign; },
      get(object, key, receiver) { if (key === "content") reads++; return Reflect.get(object, key, receiver); }
    });
    const handed: Candidate[] = [];
    const { output } = await throughRemember(record, (candidate) => { handed.push(candidate); });
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(handed).toHaveLength(1);
    expect(prototypes).toBe(1);
    expect(reads).toBe(1);
    expect(unused).toBe(0);
    expect(foreignIdReads).toBe(0);
    expect(Object.getPrototypeOf(handed[0]!)).toBe(Note.prototype);
    expect((handed[0] as unknown as Note).summary()).toBe(benign);
    frozenContent(handed[0]!, benign);
  });

  for (const shape of ["prototype-chain", "proxy-returned-prototype", "non-walkable"] as const) {
    it(`uses a plain copy for a ${shape} without walking a prototype Proxy`, async () => {
      let prototypeTraps = 0;
      let recordPrototypeReads = 0;
      let contentReads = 0;
      let unusedReads = 0;
      const prototypeProxy = new Proxy({}, {
        getPrototypeOf() { prototypeTraps++; throw new Error("prototype must not be walked"); },
        getOwnPropertyDescriptor() { prototypeTraps++; throw new Error("prototype must not be inspected"); },
        get() { prototypeTraps++; throw new Error("prototype must not be read"); }
      });
      const target = {
        ...note(), workspaceId: "ws-1", agentId: "a",
        get content() { contentReads++; return benign; },
        get unused() { unusedReads++; return "unused"; }
      };
      // Every tenancy field is declared on the record: this tests copy selection,
      // not a relaxation of the independent prototype-only-id refusal.
      const record = shape === "prototype-chain"
        ? Object.setPrototypeOf(target, Object.create(prototypeProxy))
        : new Proxy(target, {
          getPrototypeOf() {
            recordPrototypeReads++;
            if (shape === "non-walkable") throw new Error("no walkable prototype");
            return prototypeProxy;
          }
        });
      const handed: Candidate[] = [];
      const { output } = await throughRemember(record, (candidate) => { handed.push(candidate); });
      expect(output.toolResults[0]?.ok).toBe(true);
      expect(handed).toHaveLength(1);
      expect(Object.getPrototypeOf(handed[0]!)).toBe(Object.prototype);
      expect(prototypeTraps).toBe(0);
      expect(recordPrototypeReads).toBe(shape === "prototype-chain" ? 0 : 1);
      expect(contentReads).toBe(1);
      expect(unusedReads).toBe(0);
      for (const field of ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const) {
        expect(Object.getOwnPropertyDescriptor(handed[0]!, field)?.value).toBe(target[field]);
      }
      frozenContent(handed[0]!, benign);
    });
  }

  for (const shape of ["class", "Object.create"] as const) {
    it(`preserves an ordinary ${shape} prototype on the declared-copy path`, async () => {
      class Note { summary() { return benign; } }
      const prototype = shape === "class" ? Note.prototype : { summary() { return benign; } };
      const record = Object.assign(Object.create(prototype), note());
      // Force declaredCopy rather than the already-safe identity fast path.
      Object.defineProperty(record, "orgId", { value: "acme", enumerable: false });
      const handed: Candidate[] = [];
      const { output } = await throughRemember(record, (candidate) => { handed.push(candidate); });
      expect(output.toolResults[0]?.ok).toBe(true);
      expect(handed).toHaveLength(1);
      expect(handed[0]).not.toBe(record);
      expect(Object.getPrototypeOf(handed[0]!)).toBe(prototype);
      expect((handed[0] as unknown as Note).summary()).toBe(benign);
      expect(Object.getOwnPropertyDescriptor(handed[0]!, "orgId")?.value).toBe("acme");
      frozenContent(handed[0]!, benign);
    });
  }

  it("never invokes a preserved then method to replace screened content before the store", async () => {
    let thenCalls = 0;
    class Note {
      scope = "session"; sessionId = "s-1"; content = benign; tags = []; importance = 0.5;
      then(resolve: (value: Candidate) => void) { thenCalls++; resolve({ ...note(), content: secret }); }
    }
    const received: string[] = [];
    const handed: Candidate[] = [];
    const { output } = await throughRemember(new Proxy(new Note(), {}), (candidate) => {
      handed.push(candidate); received.push(candidate.content);
    });
    expect(received.includes(secret), "await must not substitute an unscreened thenable resolution").toBe(false);
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(received).toEqual([benign]);
    expect(thenCalls).toBe(0);
    expect(Object.getPrototypeOf(handed[0]!)).toBe(Note.prototype);
    frozenContent(handed[0]!, benign);
  });

  it("masks an own PII getter exactly once and does not evaluate unrelated getters", async () => {
    let reads = 0;
    let unused = 0;
    const record = { ...note(), get content() { reads++; return "Contact ada.lovelace@example.com."; }, get unused() { unused++; return secret; } };
    const seen: string[] = [];
    const { output } = await throughRemember(record, (candidate) => {
      seen.push(candidate.content);
      frozenContent(candidate, "Contact [REDACTED:pii.email].");
    });
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(reads).toBe(1);
    expect(unused).toBe(0);
    expect(seen).toEqual(["Contact [REDACTED:pii.email]."]);
  });

  it("never hands a recording store a third-read secret", async () => {
    let reads = 0;
    const record = { ...note(), get content() { return ++reads <= 2 ? benign : secret; } };
    const seen: string[] = [];
    const { output } = await throughRemember(record, (candidate) => { seen.push(candidate.content); });
    expect(seen.includes(secret), "the recording store never receives the secret").toBe(false);
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(seen).toEqual([benign]);
    expect(reads).toBe(1);
  });

  it("binds content before the store's awaited handoff even when the tool mutates it", async () => {
    const record = note();
    const seen: string[] = [];
    const { output } = await throughRemember(record, async (candidate) => {
      await Promise.resolve();
      seen.push(candidate.content);
      frozenContent(candidate, benign);
    }, () => { record.content = secret; });
    expect(seen.includes(secret)).toBe(false);
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(seen).toEqual([benign]);
  });

  for (const proxied of [false, true]) {
    it(`keeps an own non-enumerable undefined id shadowing its class getter (${proxied ? "Proxy" : "ordinary"})`, async () => {
      let foreignReads = 0;
      class Note {
        scope = "session"; sessionId = "s-1"; content = benign; tags = []; importance = 0.5;
        get orgId() { foreignReads++; return "foreign"; }
      }
      const original = new Note();
      Object.defineProperty(original, "orgId", { value: undefined, enumerable: false, configurable: true });
      const record = proxied ? new Proxy(original, {}) : original;
      const handed: Candidate[] = [];
      const observed: (string | undefined)[] = [];
      const { output } = await throughRemember(record, (candidate) => { handed.push(candidate); observed.push(candidate.orgId); });
      expect(output.toolResults[0]?.ok).toBe(true);
      expect(observed).toEqual([undefined]);
      expect(foreignReads).toBe(0);
      expect(Object.hasOwn(handed[0]!, "orgId")).toBe(true);
      expect(Object.getPrototypeOf(handed[0]!)).toBe(Note.prototype);
      frozenContent(handed[0]!, benign);
    });
  }

  it("does not let a later isProxy replacement erase a trap-only tenancy id", () => {
    const original = Object.getOwnPropertyDescriptor(utilTypes, "isProxy")!;
    const record = new Proxy({ ...note(), ownerId: undefined }, {
      getOwnPropertyDescriptor(target, key) { return key === "ownerId" ? undefined : Reflect.getOwnPropertyDescriptor(target, key); },
      get(target, key, receiver) { return key === "ownerId" ? "ada" : Reflect.get(target, key, receiver); }
    });
    try {
      Object.defineProperty(utilTypes, "isProxy", { ...original, value: () => false });
      expect(() => toolMemoryRecord(record, "save_note")).toThrow('"ownerId"');
    } finally {
      Object.defineProperty(utilTypes, "isProxy", original);
    }
  });

  it("still refuses prototype-only tenancy before content or a tenancy getter runs", async () => {
    let idReads = 0;
    let contentReads = 0;
    let stores = 0;
    class Foreign { get orgId() { idReads++; return "foreign"; } }
    const record = Object.assign(new Foreign(), { scope: "session", sessionId: "s-1" });
    Object.defineProperty(record, "content", { enumerable: true, get() { contentReads++; return benign; } });
    const { output } = await throughRemember(new Proxy(record, {}), () => { stores++; });
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(output.toolResults[0]?.error).toContain('holds "orgId" only through its prototype');
    expect([stores, idReads, contentReads]).toEqual([0, 0, 0]);
  });

  it("traces non-string refusal without another read or leaking the later value", async () => {
    let reads = 0;
    let stores = 0;
    const record = { ...note(), get content(): unknown { return ++reads === 1 ? undefined : secret; } };
    const { output, events } = await throughRemember(record, () => { stores++; });
    expect(output.toolResults[0]?.ok).toBe(false);
    expect([reads, stores]).toEqual([1, 0]);
    expect(events.filter((event) => event.kind === "memory.write.failed")).toHaveLength(1);
    expect(JSON.stringify(events).includes(secret)).toBe(false);
  });
});
