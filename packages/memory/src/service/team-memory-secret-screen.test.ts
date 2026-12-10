import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createMemoryEventLog,
  type MemoryContentEventKind,
  type MemoryEventContent
} from "../event-log/index.js";
import { ManagedMemoryError } from "./errors.js";
import { createManagedMemoryGate } from "./gate.js";
import { createMemoryScopeTree } from "./scope-tree.js";
import { createManagedMemoryService } from "./service.js";

const ADMIN = "screen-admin";
const WRITER = "screen-writer";
const READER = "screen-reader";
const ORG = "org:screen-fixture";
const TEAM = `${ORG}/team:shared`;
const AT = "2026-07-01T00:00:00.000Z";
// synthetic test value (fi-security e126d4a6)
const KEY = "sk-syntheticTeamMemoryKey1234567890";
const BASELINE = "baseline team note";
const surfaces = ["service", "gate-local", "gate-service"] as const;
type Surface = typeof surfaces[number];
const kinds = ["observe", "claim", "lesson", "consolidate"] as const;
const blockedContent: readonly { label: string; content: MemoryEventContent }[] = [
  { label: "plain text", content: { text: `deployment note ${KEY} do not retain` } },
  { label: "nested data", content: { data: { nested: { value: KEY } } } },
  // JSON.parse defines "__proto__" as an own data property; its value must be screened like any other field
  { label: "own __proto__ value", content: { text: "Prototype-named field note", data: JSON.parse(`{"__proto__":"${KEY}","keep":"visible"}`) } }
];
const unchangedContent: readonly { label: string; content: MemoryEventContent }[] = [
  {
    label: "clean",
    content: { text: "Keep this note byte-identical.\nSecond line.", data: { count: 7, flags: [true, null, "plain"] } }
  },
  {
    label: "own __proto__ key",
    // JSON.parse defines "__proto__" as an own data property; the screen must not drop it from what is stored
    content: { text: "Prototype-named field note", data: JSON.parse('{"__proto__":"ordinary customer note","keep":"visible"}') }
  },
  {
    label: "email",
    content: {
      text: "Contact teammate@example.com\nFollow up tomorrow.",
      data: { "teammate@example.com": { email: "teammate@example.com" } }
    }
  }
];

afterEach(() => { vi.restoreAllMocks(); });

function fixture(surface: Surface, node: string) {
  const eventLog = createMemoryEventLog({ now: () => AT });
  const service = createManagedMemoryService({
    eventLog,
    tree: createMemoryScopeTree({ now: () => AT }),
    superAdminIds: [ADMIN],
    now: () => AT
  });
  service.addNode(ADMIN, { path: ORG });
  service.addNode(ADMIN, { path: TEAM });
  service.grant(ADMIN, node, WRITER, ["read", "write", "consolidate"]);
  service.grant(ADMIN, node, READER, ["read"]);
  const scope = service.tree.requireNode(node).scopeRef;
  const gate = createManagedMemoryGate({
    eventLog,
    ...(surface === "gate-local" ? {} : { service, adminActor: ADMIN }),
    graph: false,
    now: () => AT
  });
  if (surface === "gate-local") {
    gate.grant(scope, WRITER, ["read", "write", "consolidate"]);
    gate.grant(scope, READER, ["read"]);
  }
  const append = vi.spyOn(eventLog, "append");
  const write = (kind: MemoryContentEventKind, content: MemoryEventContent, principalId = WRITER) =>
    surface === "service"
      ? service.write({ id: principalId }, node, { kind, content })
      : gate.write({ principalId, scope, kind, content });
  const read = async () => surface === "service"
    ? service.read(READER, { node, recursive: false, includeUnverified: true }).entries.map((entry) => entry.text)
    : (await gate.recall({ principalId: READER, scope })).items.map((item) => item.content);
  return { eventLog, service, append, write, read };
}

function expectBlocked(operation: () => unknown): void {
  let error: unknown;
  try { operation(); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(ManagedMemoryError);
  if (!(error instanceof ManagedMemoryError)) throw new Error("Expected a typed managed-memory refusal.");
  expect(error.code).toBe("MMS_WRITE_BLOCKED");
  expect(String(error)).toBe("ManagedMemoryError: Memory write blocked by credential screening.");
  expect(JSON.parse(JSON.stringify(error))).toEqual({ name: "ManagedMemoryError", code: "MMS_WRITE_BLOCKED" });
  expect(error.details).toBeUndefined();
  expect(error.stack).not.toContain(KEY);
  expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(KEY);
}

describe.each(surfaces)("managed credential screen: %s", (surface) => {
  describe.each([ORG, TEAM])("scope %s", (node) => {
    for (const kind of kinds) {
      it.each(blockedContent)(`${kind} refuses $label before append and keeps it from another granted principal`, async ({ content }) => {
        const f = fixture(surface, node);
        f.write("observe", { text: BASELINE });
        expect(await f.read()).toEqual([BASELINE]);
        const before = JSON.stringify(f.eventLog.list());
        const inputBefore = JSON.stringify(content);
        f.append.mockClear();

        expectBlocked(() => f.write(kind, content));

        expect(f.append).not.toHaveBeenCalled();
        expect(JSON.stringify(f.eventLog.list())).toBe(before);
        expect(JSON.stringify(content)).toBe(inputBefore);
        expect(await f.read()).toEqual([BASELINE]);
        const shared = f.service.read(READER, { node, recursive: false, includeUnverified: true });
        expect(shared.entries.map((entry) => entry.text)).toEqual([BASELINE]);
        expect(JSON.stringify(shared)).not.toContain(KEY);
      });
    }

    it.each(unchangedContent)("stores $label text and data byte-identically", async ({ content }) => {
      const f = fixture(surface, node);
      const before = JSON.stringify(content);

      const event = f.write("observe", content);

      expect(f.append).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(f.append.mock.calls[0]?.[0].content)).toBe(before);
      expect(JSON.stringify(event.content)).toBe(before);
      expect(JSON.stringify(f.eventLog.list()[0]?.content)).toBe(before);
      expect(JSON.stringify(content)).toBe(before);
      expect(event.producer.id).toBe(WRITER);
      expect(event.scope.id).toBe(node);
      expect(await f.read()).toEqual([
        surface === "service" ? content.text : `${content.text}\n${JSON.stringify(content.data)}`
      ]);
      expect(f.service.read(READER, { node, recursive: false }).entries[0]?.text).toBe(content.text);
    });

    it("keeps ACL denial ahead of credential screening", () => {
      const f = fixture(surface, node);
      expect(() => f.write("observe", { text: KEY }, READER)).toThrow(
        expect.objectContaining({ code: "MMS_ACCESS_DENIED" })
      );
      expect(f.append).not.toHaveBeenCalled();
      expect(f.eventLog.list()).toHaveLength(0);
    });
  });
});

describe("managed content screening does not change control events", () => {
  it.each(["deleteNode", "redactNode"] as const)("leaves %s unchanged", (operation) => {
    const f = fixture("service", TEAM);
    f.write("observe", { text: BASELINE });
    expect(f.service[operation](ADMIN, TEAM, "privacy request")).toBe(1);
    expect(f.eventLog.list().map((event) => event.kind)).toEqual([
      "observe", operation === "deleteNode" ? "delete" : "redact"
    ]);
    const shared = f.service.read(READER, { node: TEAM });
    expect(shared.entries.every((entry) => entry.text === undefined)).toBe(true);
  });
});
