// Records put at the same time through the chat's credential check reach the store in the order of the calls, also when the
// lookup of a later one is faster. A refused or failed record stops nothing.
import type { MemoryStore } from "@omega/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  KnownCredentialMemoryWriteRefusedError,
  withKnownCredentialMemoryWrites,
} from "./known-credential-memory.js";

const { MARKER, waits } = vi.hoisted(() => ({
  MARKER: "Qv7Lm2Xc9Vb4Nn8Kk1Pp6Rr3Tt0Yy5Ww",
  waits: [] as number[],
}));
vi.mock("../connect/known-secret-values.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../connect/known-secret-values.js")>();
  return {
    ...actual,
    knownSecretValues: vi.fn(async () => {
      const wait = waits.shift() ?? 0;
      await new Promise((resolve) => setTimeout(resolve, Math.abs(wait)));
      if (wait < 0) throw new Error("the lookup failed");
      return [MARKER];
    }),
  };
});
const record = (content: string): Parameters<MemoryStore["put"]>[0] => ({
  scope: "workspace",
  workspaceId: "p",
  content,
  tags: [],
  importance: 0.5,
});
const outcome = (write: Promise<unknown>): Promise<string> =>
  write.then(
    () => "saved",
    (error: unknown) =>
      error instanceof KnownCredentialMemoryWriteRefusedError
        ? "refused"
        : (error as Error).message,
  );

describe("records put at the same time keep the order of the calls", () => {
  let order: string[];
  let running: number;
  let most: number;
  let memory: MemoryStore;
  beforeEach(() => {
    order = [];
    running = 0;
    most = 0;
    waits.length = 0;
    memory = withKnownCredentialMemoryWrites(
      {
        async put(entry: { content: string }) {
          order.push(entry.content);
          most = Math.max(most, ++running);
          await new Promise((resolve) => setTimeout(resolve, 20));
          running -= 1;
          if (entry.content === "disk") throw new Error("the disk is full");
          return { id: entry.content };
        },
      } as unknown as MemoryStore,
      {},
    );
  });
  it("a slow lookup of the first one does not let the second one pass, and the store gets both at once", async () => {
    waits.push(30, 0, 10);
    await Promise.all(["one", "two", "three"].map((text) => memory.put(record(text))));
    expect(order).toEqual(["one", "two", "three"]);
    expect(most).toBe(3);
  });
  it("each one is told its own result", async () => {
    waits.push(20, 0, -5, 0, 0);
    const results = await Promise.all(
      ["one", `with ${MARKER}`, "lookup", "disk", "five"].map((text) =>
        outcome(memory.put(record(text))),
      ),
    );
    expect(results).toEqual(["saved", "refused", "the lookup failed", "the disk is full", "saved"]);
    expect(order).toEqual(["one", "disk", "five"]);
  });
});
