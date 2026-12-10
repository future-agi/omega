import { describe, expect, it } from "vitest";
import { createMemoryWriteGate } from "./guards/gate.js";
import { screenMemoryRecordWrite } from "./stores/memory-store-write-gate.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

const SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";
const fields = { scope: "session" as const, sessionId: "s1", tags: [], importance: 0.5 };

describe("ruling 716 single-read memory snapshot", () => {
  it("refuses undefined-then-secret content after exactly one read", () => {
    let reads = 0;
    const record = { ...fields, get content(): string { return (reads++ === 0 ? undefined : SECRET) as unknown as string; } };
    expect(() => screenMemoryRecordWrite(undefined, record)).toThrow("string content");
    expect(reads).toBe(1);
  });

  it("binds a Proxy get trap's benign first answer, never its later secret", () => {
    let reads = 0;
    const record = new Proxy({ ...fields, content: "benign" }, {
      get(target, key, receiver) { return key === "content" ? (reads++ === 0 ? "benign" : SECRET) : Reflect.get(target, key, receiver); }
    });
    const screened = screenMemoryRecordWrite(undefined, record);
    expect(screened === record).toBe(false);
    expect(screened.content === "benign").toBe(true);
    expect(screened.content === "benign").toBe(true);
    expect(reads).toBe(1);
    expect(Object.getOwnPropertyDescriptor(screened, "content")).toEqual({ value: "benign", enumerable: true, writable: false, configurable: false });
  });

  it("keeps the screened value across an awaited screen-to-store gap", async () => {
    const record = { ...fields, content: "benign" };
    const screened = screenMemoryRecordWrite(undefined, record);
    await Promise.resolve().then(() => { record.content = SECRET; });
    const observed: string[] = [];
    const customStore = { async put(candidate: typeof record) { observed.push(candidate.content); } };
    await customStore.put(screened);
    expect(observed).toHaveLength(1);
    expect(observed[0] === "benign").toBe(true);
    expect(Reflect.set(screened, "content", SECRET)).toBe(false);
  });

  it("preserves prototype methods without evaluating an unrelated getter", () => {
    let reads = 0;
    let unusedReads = 0;
    class Note {
      scope = "session" as const;
      sessionId = "s1";
      tags: string[] = [];
      importance = 0.5;
      prefix = "NOTE";
      get content() { reads++; return "benign"; }
      title() { return `${this.prefix}: ${this.content.toUpperCase()}`; }
    }
    const record = new Note();
    Object.defineProperty(record, "unused", { enumerable: true, get() { unusedReads++; return SECRET; } });
    const screened = screenMemoryRecordWrite(undefined, record);
    expect(screened === record).toBe(false);
    expect(screened).toBeInstanceOf(Note);
    expect(screened.title() === "NOTE: BENIGN").toBe(true);
    expect(reads).toBe(1);
    expect(unusedReads).toBe(0);
    expect(Object.getOwnPropertyDescriptor(screened, "unused")?.get).toBe(Object.getOwnPropertyDescriptor(record, "unused")?.get);
  });

  it("passes through only immutable own content without findings, never a Proxy", () => {
    const record = Object.freeze({ ...fields, content: "benign" });
    expect(screenMemoryRecordWrite(undefined, record)).toBe(record);
    const proxy = new Proxy(record, {});
    const screened = screenMemoryRecordWrite(undefined, proxy);
    expect(screened === proxy).toBe(false);
    expect(screened.content === "benign").toBe(true);
    const mutable = { ...fields, content: "benign" };
    expect(screenMemoryRecordWrite(undefined, mutable) === mutable).toBe(false);
    const inherited = Object.create(record) as typeof record;
    expect(screenMemoryRecordWrite(undefined, inherited) === inherited).toBe(false);
  });

  it("masks a frozen record into another immutable-content instance", () => {
    const record = Object.freeze({ ...fields, content: "Contact ada@example.com" });
    const screened = screenMemoryRecordWrite(undefined, record);
    expect(screened === record).toBe(false);
    expect(screened.content).toBe("Contact [REDACTED:pii.email]");
    expect(Object.getOwnPropertyDescriptor(screened, "content")?.writable).toBe(false);
    expect(record.content).toBe("Contact ada@example.com");
  });

  it("never re-reads a getter when masking or removing old finding previews", () => {
    let reads = 0;
    const record = {
      ...fields,
      get content() { reads++; return "Contact ada@example.com"; },
      metadata: { memoryGuard: { findings: [{ detector: "pii.email", class: "pii", field: "text", redactedPreview: "legacy-prefix" }] } }
    };
    const screened = screenMemoryRecordWrite(undefined, record);
    expect(reads).toBe(1);
    expect(screened.content).toBe("Contact [REDACTED:pii.email]");
    expect(JSON.stringify(screened.metadata)).not.toContain("legacy-prefix");
  });

  it("scrubs old previews on a clean content snapshot without re-reading", () => {
    let reads = 0;
    const record = {
      ...fields,
      get content() { reads++; return "benign"; },
      metadata: { memoryGuard: { findings: [{ detector: "pii.email", class: "pii", field: "text", redactedPreview: "legacy-prefix" }] } }
    };
    const screened = screenMemoryRecordWrite(undefined, record);
    expect(reads).toBe(1);
    expect(screened.content === "benign").toBe(true);
    expect(JSON.stringify(screened.metadata)).not.toContain("legacy-prefix");
    expect(Object.getOwnPropertyDescriptor(screened, "content")?.configurable).toBe(false);
  });

  it("store put screens the first getter answer and stores only that answer", async () => {
    let reads = 0;
    const store = new InMemoryMemoryStore();
    const saved = await store.put({ ...fields, get content() { return reads++ === 0 ? "benign" : SECRET; } });
    expect(reads).toBe(1);
    expect(saved.content === "benign").toBe(true);
  });

  it("preserves enumerable key order while freezing the captured content", () => {
    const record = { scope: fields.scope, content: "benign", sessionId: "s1", tags: [], importance: 0.5 };
    const screened = screenMemoryRecordWrite(undefined, record);
    expect(Object.keys(screened)).toEqual(Object.keys(record));
    expect(JSON.stringify(screened)).toBe(JSON.stringify(record));
    expect(screened === record).toBe(false);
  });

  it("opt-out retains identity and does not evaluate content", () => {
    let reads = 0;
    const record = { ...fields, get content() { reads++; return SECRET; } };
    expect(screenMemoryRecordWrite(false, record)).toBe(record);
    expect(reads).toBe(0);
  });

  it("a custom screen cannot race a mutable record before its result is stored", () => {
    const record = { ...fields, content: "benign" };
    const gate = createMemoryWriteGate();
    const screened = screenMemoryRecordWrite({ screen(input) { record.content = SECRET; return gate.screen(input); } }, record);
    expect(screened.content === "benign").toBe(true);
    expect(record.content === SECRET).toBe(true);
  });
});
